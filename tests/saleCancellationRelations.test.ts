import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../src/generated/business/index.js";
import {
  createPurchaseCertificateFromSale,
  getPurchaseCertificateById,
  issuePurchaseCertificate,
  updatePurchaseCertificate,
} from "../services/purchaseCertificatesService.js";
import { updateWorkOrderStatus, deleteWorkOrder } from "../services/workOrdersService.js";

describe("venta anulada y documentos vinculados", () => {
  it("protege los borradores vinculados y conserva la lectura de certificados emitidos", async () => {
    const sale = { saleCancelledAt: new Date("2026-12-01T14:00:00Z") };
    const draft = { certificateStatus: "DRAFT", sale };
    const issued = { ...draft, certificateStatus: "ISSUED" };
    const tx = {
      sale: { findUnique: vi.fn().mockResolvedValue(sale) },
      purchaseCertificate: {
        findUnique: vi.fn().mockResolvedValue(draft),
        count: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
    };
    const database = {
      ...tx,
      $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)),
    };
    const prisma = database as unknown as PrismaClient;
    await expect(
      createPurchaseCertificateFromSale(
        {
          saleId: "sale",
          createdByUserId: "user",
          businessId: undefined,
          comment: undefined,
          issuedDate: undefined,
          responsibleName: undefined,
        },
        prisma,
      ),
    ).rejects.toMatchObject({ code: "SALE_CANCELLED" });
    await expect(
      updatePurchaseCertificate("cert", { certificateComment: "Nuevo texto" }, prisma),
    ).rejects.toMatchObject({ code: "SALE_CANCELLED" });
    const issueInput = {
      purchaseCertificateId: "cert",
      issuedByUserId: "user",
      businessId: undefined,
    };
    await expect(issuePurchaseCertificate(issueInput, prisma)).rejects.toMatchObject({
      code: "SALE_CANCELLED",
    });

    tx.purchaseCertificate.findUnique.mockResolvedValue(issued);
    await expect(getPurchaseCertificateById("cert", prisma)).resolves.toEqual(issued);
    await expect(issuePurchaseCertificate(issueInput, prisma)).resolves.toEqual(issued);
    expect(tx.purchaseCertificate.create).not.toHaveBeenCalled();
    expect(tx.purchaseCertificate.update).not.toHaveBeenCalled();
  });
});

describe("anulación y estado de entrega", () => {
  it("sincroniza una OT entregada y la venta en la misma transacción", async () => {
    const tx = {
      workOrder: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ workOrderStatus: "READY_FOR_DELIVERY", saleId: "sale" }),
        findMany: vi.fn().mockResolvedValue([{ workOrderStatus: "DELIVERED" }]),
        update: vi.fn().mockResolvedValue({ workOrderStatus: "DELIVERED" }),
      },
      sale: { update: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)),
    };
    await expect(
      updateWorkOrderStatus("order", "DELIVERED", prisma, { userId: "actor" }),
    ).resolves.toEqual({ workOrderStatus: "DELIVERED" });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { saleId: "sale" },
      data: expect.objectContaining({
        saleDeliveryStatus: "DELIVERED",
        saleDeliveredByUserId: "actor",
      }),
    });
  });

  it("sincroniza la entrega al resolver una OT sin despacho", async () => {
    const tx = {
      workOrder: {
        findUnique: vi.fn().mockResolvedValue({ workOrderStatus: "CREATED", saleId: "sale" }),
        findMany: vi.fn().mockResolvedValue([]),
        delete: vi.fn().mockResolvedValue({ workOrderId: "order" }),
      },
      sale: { update: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)),
    };
    await expect(deleteWorkOrder("order", prisma)).resolves.toEqual({ workOrderId: "order" });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { saleId: "sale" },
      data: { saleDeliveryStatus: null, saleDeliveredAt: null, saleDeliveredByUserId: null },
    });
  });
});
