import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../../src/generated/business/index.js";
import { DEFAULT_BUSINESS_TIMEZONE } from "../../libs/businessTimezone.js";
import { getDailySaleByDateService } from "../dailySalesService.js";
import { closureToday } from "../financial/dailyClosure.js";
import {
  PAYMENT_METHODS,
  TRANSACTION_DIRECTIONS,
  TRANSACTION_TYPES,
} from "../financial/cashBook.js";
import { recordFinancialTransaction } from "../financial/financialLedgerService.js";
import { applyInventoryMovement } from "../inventory/inventoryService.js";

export class SaleCancellationError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function assertSaleActive(sale: { saleCancelledAt?: Date | null } | null) {
  if (!sale) throw new SaleCancellationError(404, "SALE_NOT_FOUND", "Venta no encontrada.");
  if (sale.saleCancelledAt)
    throw new SaleCancellationError(409, "SALE_CANCELLED", "La venta está anulada.");
}

const cancellationInput = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  creditNoteFolio: z.number().int().positive().max(2147483647).optional(),
  restock: z.record(z.string().min(1).max(100), z.number().int().min(0).max(2147483647)),
  previewVersion: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

const refundInput = z.strictObject({
  paymentId: z.string().trim().min(1).max(100),
});

const cancellationSelection = {
  saleCancelledAt: true,
  saleCancellationReason: true,
  saleCreditNoteFolio: true,
  cancelledBy: { select: { userFirstName: true, userLastName: true } },
} satisfies Prisma.SaleSelect;

type CancellationRecord = Prisma.SaleGetPayload<{ select: typeof cancellationSelection }>;

function cancellationRecord(sale: CancellationRecord) {
  const { saleCancelledAt, saleCancellationReason, saleCreditNoteFolio, cancelledBy } = sale;
  return { saleCancelledAt, saleCancellationReason, saleCreditNoteFolio, cancelledBy };
}

const dayClosedMessage = "El día de caja está cerrado.";

async function checkCashDay(tx: Prisma.TransactionClient, timeZone: string) {
  // Use the start of this database transaction for closing-day checks and all operation records.
  const [{ operationAt }] = await tx.$queryRaw<{ operationAt: Date }[]>`
    SELECT CURRENT_TIMESTAMP AS "operationAt"
  `;
  const closed = Boolean(await getDailySaleByDateService(closureToday(timeZone, operationAt), tx));
  return { operationAt, closed };
}

async function readCancellationContext(db: Prisma.TransactionClient, saleId: string) {
  const sale = await db.sale.findUnique({
    where: { saleId },
    include: {
      cancelledBy: cancellationSelection.cancelledBy,
      SaleDetail: {
        where: { saleDetailType: "PRODUCT", saleDetailProductId: { not: null } },
        orderBy: { saleDetailId: "asc" },
        select: {
          saleDetailId: true,
          saleDetailQuantity: true,
          saleDetailProductId: true,
          product: { select: { productName: true, productSKU: true, productStatus: true } },
        },
      },
      Payment: {
        where: { paymentAmount: { gt: 0 } },
        orderBy: [{ createdAt: "asc" }, { paymentId: "asc" }],
        select: { paymentId: true, paymentAmount: true, paymentMethod: true, createdAt: true },
      },
      taxDocuments: { select: { status: true, documentType: true, folio: true } },
      WorkOrder: { select: { workOrderStatus: true } },
    },
  });
  if (!sale) throw new SaleCancellationError(404, "SALE_NOT_FOUND", "Venta no encontrada.");

  const detailIds = sale.SaleDetail.map((detail) => detail.saleDetailId);
  const [stockMovements, refunds] = await Promise.all([
    detailIds.length
      ? db.inventoryMovement.groupBy({
          by: ["referenceId", "productId", "movementType"],
          where: {
            referenceType: "SALE_DETAIL",
            referenceId: { in: detailIds },
            movementType: { in: ["VENTA", "DEVOLUCION", "ANULACION_VENTA"] },
          },
          _sum: { quantityDelta: true },
        })
      : [],
    sale.saleCancelledAt && sale.Payment.length
      ? db.transactions.findMany({
          where: {
            transactionType: TRANSACTION_TYPES.SALE_REFUND,
            transactionTable: "Payment",
            transactionRecordId: { in: sale.Payment.map((payment) => payment.paymentId) },
          },
          select: { transactionRecordId: true, createdAt: true },
        })
      : [],
  ]);
  const refundedAt = new Map(
    refunds.map((refund) => [refund.transactionRecordId, refund.createdAt]),
  );
  const productByDetail = new Map(
    sale.SaleDetail.map((detail) => [detail.saleDetailId, detail.saleDetailProductId]),
  );
  const netStockByDetail = new Map<string, number>();
  const restocked = new Map<string, number>();
  for (const movement of stockMovements) {
    const detailId = movement.referenceId;
    if (!detailId || productByDetail.get(detailId) !== movement.productId) continue;
    const quantity = movement._sum.quantityDelta ?? 0;
    netStockByDetail.set(detailId, (netStockByDetail.get(detailId) ?? 0) + quantity);
    if (movement.movementType === "ANULACION_VENTA") restocked.set(detailId, quantity);
  }
  const paid = sale.Payment.reduce((sum, payment) => sum + payment.paymentAmount, 0);
  const acceptedDocuments = sale.taxDocuments.filter((doc) => doc.status === "ACCEPTED");
  const taxDocument = acceptedDocuments[0] ?? null;
  const unresolvedFiscalDocument = sale.taxDocuments.some(
    (doc) => doc.status !== "ACCEPTED" && doc.status !== "REJECTED",
  );
  const blockReason = sale.WorkOrder.some((order) => order.workOrderStatus !== "DELIVERED")
    ? "Resuelve las órdenes de trabajo pendientes antes de anular la venta."
    : unresolvedFiscalDocument || acceptedDocuments.length > 1
      ? "Revisa el estado del documento tributario antes de anular la venta."
      : null;
  const products = sale.SaleDetail.flatMap((detail) => {
    const maxQuantity = Math.min(
      detail.saleDetailQuantity,
      Math.max(0, -(netStockByDetail.get(detail.saleDetailId) ?? 0)),
    );
    if (
      !detail.saleDetailProductId ||
      !detail.product ||
      detail.product.productStatus === "DELETED" ||
      maxQuantity <= 0
    )
      return [];
    return [
      {
        detailId: detail.saleDetailId,
        productId: detail.saleDetailProductId,
        name: detail.product.productName,
        sku: detail.product.productSKU,
        maxQuantity,
      },
    ];
  });
  const pending = sale.saleCancelledAt ? 0 : Math.max(0, sale.saleTotal - paid);
  const previewVersion = createHash("sha256")
    .update(
      JSON.stringify([
        saleId,
        sale.updatedAt,
        pending,
        sale.Payment,
        products,
        taxDocument,
        blockReason,
      ]),
    )
    .digest("hex");
  return {
    sale,
    products,
    restocked,
    preview: {
      cancelledAt: sale.saleCancelledAt,
      cancellation: sale.saleCancelledAt ? cancellationRecord(sale) : null,
      pending,
      previewVersion,
      products: products.map(({ detailId, name, sku, maxQuantity }) => ({
        detailId,
        name,
        sku,
        maxQuantity,
      })),
      payments: sale.Payment.map((payment) => ({
        ...payment,
        refundedAt: refundedAt.get(payment.paymentId) ?? null,
      })),
      taxDocument,
      blockReason,
    },
  };
}

export async function previewSaleCancellation(
  prisma: PrismaClient,
  saleId: string,
  timeZone = DEFAULT_BUSINESS_TIMEZONE,
) {
  return prisma.$transaction(
    async (tx) => {
      const { preview, sale } = await readCancellationContext(tx, saleId);
      const { closed } = await checkCashDay(tx, timeZone);
      return {
        ...preview,
        blockReason:
          closed && sale.saleChannel !== "WEB"
            ? dayClosedMessage
            : preview.cancelledAt
              ? null
              : preview.blockReason,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

type SaleOperation = {
  prisma: PrismaClient;
  saleId: string;
  userId: string;
  timeZone: string;
  body: unknown;
};

export async function cancelSale({ prisma, saleId, userId, timeZone, body }: SaleOperation) {
  const input = cancellationInput.safeParse(body);
  if (!input.success)
    throw new SaleCancellationError(
      400,
      "INVALID_SALE_CANCELLATION",
      "Revisa el motivo, el folio y las unidades a reponer.",
    );

  return prisma.$transaction(
    async (tx) => {
      const { sale, products, restocked, preview } = await readCancellationContext(tx, saleId);
      const { reason, creditNoteFolio, restock, previewVersion } = input.data;
      const selected = Object.entries(restock).filter(([, units]) => units > 0);
      if (sale.saleCancelledAt) {
        if (
          sale.saleCancellationReason !== reason ||
          sale.saleCreditNoteFolio !== (creditNoteFolio ?? null) ||
          restocked.size !== selected.length ||
          selected.some(([detailId, units]) => restocked.get(detailId) !== units)
        ) {
          throw new SaleCancellationError(
            409,
            "SALE_ALREADY_CANCELLED",
            "La venta ya se anuló con otros datos. Consulta el registro guardado.",
          );
        }
        return cancellationRecord(sale);
      }
      const { operationAt, closed } = await checkCashDay(tx, timeZone);
      if (closed && sale.saleChannel !== "WEB")
        throw new SaleCancellationError(409, "DAY_CLOSED", dayClosedMessage);
      if (preview.blockReason)
        throw new SaleCancellationError(409, "SALE_CANCELLATION_BLOCKED", preview.blockReason);
      if (previewVersion && previewVersion !== preview.previewVersion)
        throw new SaleCancellationError(
          409,
          "SALE_CHANGED",
          "Los datos de la venta cambiaron. Actualiza la vista y confirma nuevamente.",
        );
      if (preview.taxDocument && !creditNoteFolio)
        throw new SaleCancellationError(
          409,
          "CREDIT_NOTE_REQUIRED",
          "Ingresa el folio de la nota de crédito ya emitida para esta venta.",
        );

      const byId = new Map(products.map((product) => [product.detailId, product]));
      const movements = selected
        .map(([detailId, quantityDelta]) => {
          const product = byId.get(detailId);
          if (!product || quantityDelta > product.maxQuantity)
            throw new SaleCancellationError(
              409,
              "INVALID_RESTOCK",
              "Las unidades a reponer superan las descontadas en la venta.",
            );
          return { ...product, quantityDelta };
        })
        .sort((a, b) => a.productId.localeCompare(b.productId));
      for (const { productId, detailId, quantityDelta } of movements) {
        await applyInventoryMovement(tx, {
          webSale: sale.saleChannel === "WEB",
          productId,
          movementType: "ANULACION_VENTA",
          quantityDelta,
          allowNegativeOverride: true,
          referenceType: "SALE_DETAIL",
          referenceId: detailId,
          referenceLabel: sale.saleNumber
            ? `Anulación venta #${sale.saleNumber}`
            : `Anulación venta ${saleId}`,
          reason,
          createdByUserId: userId,
          occurredAt: operationAt,
        });
      }

      return tx.sale.update({
        where: { saleId },
        data: {
          saleCancelledAt: operationAt,
          saleCancelledByUserId: userId,
          saleCancellationReason: reason,
          saleCreditNoteFolio: creditNoteFolio,
          salePendingAmount: 0,
        },
        select: cancellationSelection,
      });
    },
    { isolationLevel: "Serializable" },
  );
}

export async function recordSaleRefund({ prisma, saleId, userId, timeZone, body }: SaleOperation) {
  const input = refundInput.safeParse(body);
  if (!input.success)
    throw new SaleCancellationError(
      400,
      "INVALID_SALE_REFUND",
      "Selecciona el abono que ya devolviste.",
    );

  return prisma.$transaction(
    async (tx) => {
      const sale = await tx.sale.findUnique({ where: { saleId } });
      if (!sale) throw new SaleCancellationError(404, "SALE_NOT_FOUND", "Venta no encontrada.");
      if (!sale.saleCancelledAt)
        throw new SaleCancellationError(409, "SALE_NOT_CANCELLED", "Primero anula la venta.");
      const paymentId = input.data.paymentId;
      const payment = await tx.payment.findFirst({
        where: { paymentId, saleId, paymentAmount: { gt: 0 } },
      });
      if (!payment || !PAYMENT_METHODS.has(payment.paymentMethod))
        throw new SaleCancellationError(
          400,
          "INVALID_REFUND_PAYMENT",
          "El abono no corresponde a la venta o su medio de pago no es válido.",
        );
      const existing = await tx.transactions.findFirst({
        where: {
          transactionTable: "Payment",
          transactionRecordId: paymentId,
          transactionType: TRANSACTION_TYPES.SALE_REFUND,
        },
      });
      if (existing) return { refundedAt: existing.createdAt };
      const { operationAt, closed } = await checkCashDay(tx, timeZone);
      if (closed && sale.saleChannel !== "WEB")
        throw new SaleCancellationError(409, "DAY_CLOSED", dayClosedMessage);

      const refund = await recordFinancialTransaction(tx, {
        transactionId: randomUUID(),
        transactionType: TRANSACTION_TYPES.SALE_REFUND,
        transactionTable: "Payment",
        transactionRecordId: paymentId,
        transactionMethod: payment.paymentMethod,
        amount: payment.paymentAmount,
        direction: TRANSACTION_DIRECTIONS.OUT,
        description: sale.saleNumber
          ? `Devolución de venta #${sale.saleNumber}`
          : "Devolución de venta",
        createdByUserId: userId,
        createdAt: operationAt,
        meta: { saleId },
      });
      if (!refund) throw new Error("Refund ledger entry was not recorded");
      return { refundedAt: refund.createdAt };
    },
    { isolationLevel: "Serializable" },
  );
}
