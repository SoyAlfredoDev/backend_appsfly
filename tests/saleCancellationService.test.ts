import type { Prisma, PrismaClient } from "../src/generated/business/index.js";
import {
  cancelSale,
  previewSaleCancellation,
  recordSaleRefund,
} from "../services/sales/saleCancellationService.js";
import { describe, expect, it, vi } from "vitest";

const operationAt = new Date("2026-12-01T03:00:00.001Z");
const user = { userFirstName: "Ana", userLastName: "QA" };
const payment = {
  paymentId: "pay-01",
  paymentAmount: 1000,
  paymentMethod: "2",
  createdAt: new Date("2026-11-30T14:30:00Z"),
};

function createContext({
  cancelled = false,
  closed = false,
  taxDocuments = [] as { status: string; documentType: string; folio: number }[],
} = {}) {
  const sale = {
    saleId: "sale-01",
    saleNumber: "V-001",
    saleTotal: 12000,
    updatedAt: new Date("2026-11-30T14:30:00Z"),
    saleCancelledAt: cancelled ? operationAt : null,
    saleCancellationReason: cancelled ? "Venta duplicada" : null,
    saleCreditNoteFolio: null,
    cancelledBy: cancelled ? user : null,
    SaleDetail: [
      {
        saleDetailId: "line-01",
        saleDetailQuantity: 2,
        saleDetailProductId: "product-01",
        product: { productName: "Polera negra", productSKU: "PN", productStatus: "ACTIVE" },
      },
    ],
    Payment: [payment],
    WorkOrder: [],
    taxDocuments,
  };
  const movements = [
    {
      movementType: "VENTA",
      referenceId: "line-01",
      productId: "product-01",
      _sum: { quantityDelta: -2 },
    },
    // A historical reference with the same detail ID but a different product must be ignored.
    {
      movementType: "DEVOLUCION",
      referenceId: "line-01",
      productId: "product-02",
      _sum: { quantityDelta: 2 },
    },
  ];
  if (cancelled)
    movements.push({
      movementType: "ANULACION_VENTA",
      referenceId: "line-01",
      productId: "product-01",
      _sum: { quantityDelta: 1 },
    });

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ operationAt }]),
    sale: {
      findUnique: vi.fn().mockResolvedValue(sale),
      update: vi.fn().mockResolvedValue({
        saleCancelledAt: operationAt,
        saleCancellationReason: "Venta duplicada",
        saleCreditNoteFolio: null,
        cancelledBy: user,
      }),
    },
    product: {
      findUnique: vi.fn().mockResolvedValue({
        productId: "product-01",
        productStatus: "ACTIVE",
        productStock: { quantityOnHand: 3, averageUnitCost: 1000, version: 1 },
      }),
    },
    productStock: { update: vi.fn() },
    inventoryMovement: { groupBy: vi.fn().mockResolvedValue(movements), create: vi.fn() },
    dailySales: { findFirst: vi.fn().mockResolvedValue(closed ? { dailySalesId: "day" } : null) },
    payment: { findFirst: vi.fn().mockResolvedValue(payment) },
    transactions: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      create: vi.fn().mockResolvedValue({ createdAt: operationAt }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (operation: (client: Prisma.TransactionClient) => unknown) =>
      operation(tx as unknown as Prisma.TransactionClient),
    ),
  } as unknown as PrismaClient;
  return {
    args: { prisma, saleId: sale.saleId, userId: "admin-01", timeZone: "America/Santiago" },
    sale,
    tx,
  };
}

describe("seguridad del registro de anulación", () => {
  it("conserva exactamente el registro al reenviar y rechaza una reposición distinta", async () => {
    const { args, tx } = createContext({ cancelled: true, closed: true });
    const body = { reason: "Venta duplicada", restock: { "line-01": 1 } };
    await expect(cancelSale({ ...args, body })).resolves.toEqual({
      saleCancelledAt: operationAt,
      saleCancellationReason: body.reason,
      saleCreditNoteFolio: null,
      cancelledBy: user,
    });
    await expect(
      cancelSale({ ...args, body: { ...body, restock: { "line-01": 2 } } }),
    ).rejects.toMatchObject({ code: "SALE_ALREADY_CANCELLED" });
    await expect(
      cancelSale({ ...args, body: { ...body, reason: "Otra razón" } }),
    ).rejects.toMatchObject({ code: "SALE_ALREADY_CANCELLED" });
    expect(tx.sale.update).not.toHaveBeenCalled();
    expect(tx.inventoryMovement.create).not.toHaveBeenCalled();
  });

  it("detecta un abono agregado después de consultar la venta", async () => {
    const { args, sale, tx } = createContext();
    const preview = await previewSaleCancellation(args.prisma, args.saleId, args.timeZone);
    expect(preview.pending).toBe(11000);
    expect(preview.products).toEqual([
      { detailId: "line-01", name: "Polera negra", sku: "PN", maxQuantity: 2 },
    ]);
    sale.Payment.push({ ...payment, paymentId: "new-payment" });
    await expect(
      cancelSale({
        ...args,
        body: {
          reason: "Venta duplicada",
          restock: { "line-01": 1 },
          previewVersion: preview.previewVersion,
        },
      }),
    ).rejects.toMatchObject({ code: "SALE_CHANGED" });
    expect(tx.sale.update).not.toHaveBeenCalled();
    expect(tx.inventoryMovement.create).not.toHaveBeenCalled();
  });

  it("usa el día local del registro de PostgreSQL para cerrar o guardar", async () => {
    const { args, tx } = createContext();
    await cancelSale({
      ...args,
      body: { reason: "Venta duplicada", restock: { "line-01": 1 } },
    });
    expect(tx.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productId: "product-01",
        createdAt: operationAt,
        quantityDelta: 1,
      }),
    });
    expect(tx.dailySales.findFirst).toHaveBeenCalledWith({
      where: { dailySalesDay: { startsWith: "2026-12-01" } },
    });
    expect(tx.sale.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ saleCancelledAt: operationAt }) }),
    );
  });

  it("mantiene el historial consultable cuando el día ya está cerrado", async () => {
    const { args, tx } = createContext({ cancelled: true, closed: true });
    tx.transactions.findMany.mockResolvedValue([
      { transactionRecordId: payment.paymentId, createdAt: operationAt },
    ]);
    await expect(
      previewSaleCancellation(args.prisma, args.saleId, args.timeZone),
    ).resolves.toMatchObject({
      cancellation: { saleCancelledAt: operationAt, cancelledBy: user },
      payments: [{ paymentId: payment.paymentId, refundedAt: operationAt }],
      blockReason: "El día de caja está cerrado.",
    });
    await expect(
      recordSaleRefund({ ...args, body: { paymentId: payment.paymentId } }),
    ).rejects.toMatchObject({ code: "DAY_CLOSED" });
    expect(tx.transactions.create).not.toHaveBeenCalled();
  });

  it("vincula la devolución en caja al abono original y a su venta", async () => {
    const { args, tx } = createContext({ cancelled: true });
    await expect(
      recordSaleRefund({ ...args, body: { paymentId: payment.paymentId } }),
    ).resolves.toEqual({ refundedAt: operationAt });
    expect(tx.transactions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        transactionType: "SALE_REFUND",
        createdAt: operationAt,
        transactionRecordId: payment.paymentId,
        transactionMethod: payment.paymentMethod,
        transactionNewValue: {
          saleId: args.saleId,
          amount: payment.paymentAmount,
          currency: "CLP",
          direction: "OUT",
        },
      }),
    });
  });

  it("bloquea un registro fiscal ambiguo con más de un documento aceptado", async () => {
    const { args, tx } = createContext({
      taxDocuments: [
        { status: "ACCEPTED", documentType: "BOLETA", folio: 31 },
        { status: "ACCEPTED", documentType: "FACTURA", folio: 56 },
      ],
    });
    await expect(
      cancelSale({
        ...args,
        body: {
          reason: "Venta duplicada",
          restock: {},
          creditNoteFolio: 22,
        },
      }),
    ).rejects.toMatchObject({ code: "SALE_CANCELLATION_BLOCKED" });
    expect(tx.sale.update).not.toHaveBeenCalled();
  });
});
