import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDaysToDateKey, businessDayBoundsUtc } from "../libs/businessTimezone.js";
import { PrismaClient } from "../src/generated/business/index.js";
import {
  disconnectSharedTenantClient,
  getSharedTenantClient,
} from "../services/database/sharedTenantClient.js";
import { createDailyClosureForDate } from "../services/dailySalesClosureService.js";
import { getDailySaleDetailService } from "../services/dailySalesDetailService.js";
import { closureToday } from "../services/financial/dailyClosure.js";
import { applyInventoryMovement } from "../services/inventory/inventoryService.js";
import { getInventoryMovementsReport, getMonthlySalesReport } from "../services/reportsService.js";
import { recordSalePayment } from "../services/paymentsService.js";
import { listClothingReceivables } from "../services/sales/clothingReceivables.js";
import { addGeneralSalePayment, listGeneralReceivables } from "../services/sales/generalSales.js";

const auth = vi.hoisted(() => ({ prisma: vi.fn(), members: vi.fn() }));
vi.mock("../db.js", async (original) => ({
  ...(await original<object>()),
  getPrismaForBusinessId: auth.prisma,
}));
vi.mock("../services/userBusinessService.js", async (original) => ({
  ...(await original<object>()),
  getUserBusinessById: auth.members,
}));
vi.mock("../libs/getBusinessTimezone.js", () => ({
  getBusinessTimezoneById: vi.fn().mockResolvedValue("America/Santiago"),
}));

const timeZone = "America/Santiago";
const secret = "synthetic-sale-cancellation-secret";

describe.each(["dedicated", "shared"] as const)("anulación de venta en PostgreSQL %s", (mode) => {
  const url =
    process.env.TEST_ISOLATED_DATABASE === "true" &&
    (mode === "dedicated"
      ? process.env.TEST_DEDICATED_DATABASE_URL
      : process.env.TEST_SHARED_DATABASE_URL);

  const businessId = randomUUID();
  const userId = randomUUID();
  const staffId = randomUUID();
  const today = closureToday(timeZone);
  const yesterday = addDaysToDateKey(today, -1);
  const historicalDate = businessDayBoundsUtc(yesterday, timeZone).start;
  let prisma: PrismaClient;
  let app: Parameters<typeof request>[0];
  let customerId: string;
  let productId: string;

  beforeAll(async () => {
    if (!url) return;
    vi.stubEnv("TOKEN_SECRET", secret);
    if (mode === "shared") {
      vi.stubEnv("DATABASE_SHARED_URL", url);
      prisma = (await getSharedTenantClient(businessId)) as unknown as PrismaClient;
    } else {
      prisma = new PrismaClient({ datasourceUrl: url });
    }
    app = (await import("../app.js")).default;
    auth.prisma.mockResolvedValue(prisma);
    auth.members.mockImplementation(async (id) => [
      {
        userBusinessBusinessId: businessId,
        userBusinessRole: id === userId ? "ADMIN" : "USER",
        Business: { businessStatus: "ACTIVE", businessType: "optics" },
      },
    ]);
    await prisma.user.create({
      data: {
        userId,
        userFirstName: "Admin",
        userLastName: "QA",
        userEmail: `${userId}@example.invalid`,
        userRole: "ADMIN",
      },
    });
    ({ customerId } = await prisma.customer.create({
      data: { customerFirstName: "Ana", customerLastName: "QA", createdByUserId: userId },
    }));
    const { categoryId } = await prisma.category.create({
      data: { categoryName: "Poleras QA", allowedFor: "PRODUCTS", createdByUserId: userId },
    });
    const parent = await prisma.product.create({
      data: {
        productName: "Polera QA",
        productSKU: randomUUID(),
        categoryId,
        productPrice: 30000,
        productStatus: "ACTIVE",
        productUnit: "UNIT",
        isVariantParent: true,
        createdByUserId: userId,
      },
    });
    ({ productId } = await prisma.product.create({
      data: {
        productName: "Polera QA M negra",
        productSKU: randomUUID(),
        categoryId,
        productPrice: 30000,
        productStatus: "ACTIVE",
        productUnit: "UNIT",
        variantParentId: parent.productId,
        createdByUserId: userId,
      },
    }));
    await prisma.productStock.create({
      data: { productId, quantityOnHand: 10, averageUnitCost: 5000 },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    const where = { createdByUserId: userId };
    await prisma.transactions.deleteMany({ where });
    await prisma.dailySales.deleteMany({ where });
    await prisma.inventoryMovement.deleteMany({ where });
    await prisma.workOrder.deleteMany({ where });
    await prisma.taxDocument.deleteMany({ where: { sale: where } });
    await prisma.payment.deleteMany({ where });
    await prisma.saleDetail.deleteMany({ where });
    await prisma.sale.deleteMany({ where });
    await prisma.productStock.deleteMany({ where: { productId } });
    await prisma.product.deleteMany({ where });
    await prisma.category.deleteMany({ where });
    await prisma.customer.deleteMany({ where });
    await prisma.user.deleteMany({ where: { userId } });
    if (mode === "dedicated") await prisma.$disconnect();
    else await disconnectSharedTenantClient();
    vi.unstubAllEnvs();
  });

  const headers = (id: string = userId, business: string = businessId) => ({
    Authorization: `Bearer ${jwt.sign({ payload: { id } }, secret)}`,
    "X-AppsFly-Business-Id": business,
  });

  async function createSale(date: Date, paidAmounts: number[] = [], hasProduct = false) {
    const saleId = randomUUID();
    const detailId = randomUUID();
    const paid = paidAmounts.reduce((total, amount) => total + amount, 0);
    const total = hasProduct ? 60000 : 30000;
    const paymentIds: string[] = [];
    await prisma.$transaction(async (tx) => {
      await tx.sale.create({
        data: {
          saleId,
          saleCustomerId: customerId,
          saleNumber: saleId,
          saleTotal: total,
          saleTotalPayments: paid,
          salePendingAmount: total - paid,
          createdByUserId: userId,
          createdAt: date,
        },
      });
      await tx.saleDetail.create({
        data: {
          saleDetailId: detailId,
          saleId,
          saleCustomerId: customerId,
          saleDetailProductId: hasProduct ? productId : undefined,
          saleDetailType: hasProduct ? "PRODUCT" : "SERVICE",
          saleDetailTotal: total,
          saleDetailPrice: 30000,
          saleDetailQuantity: hasProduct ? 2 : 1,
          createdByUserId: userId,
          createdAt: date,
        },
      });
      if (hasProduct) {
        await applyInventoryMovement(tx, {
          productId,
          movementType: "VENTA",
          referenceType: "SALE_DETAIL",
          referenceId: detailId,
          quantityDelta: -2,
          createdByUserId: userId,
        });
      }
      for (const [index, amount] of paidAmounts.entries()) {
        const paymentId = randomUUID();
        paymentIds.push(paymentId);
        await recordSalePayment(
          tx,
          {
            paymentId,
            saleId,
            createdByUserId: userId,
            paymentAmount: amount,
            paymentMethod: index === 0 ? "2" : "3",
            createdAt: date,
          },
          saleId,
        );
        await tx.transactions.updateMany({
          where: { transactionTable: "Payment", transactionRecordId: paymentId },
          data: { createdAt: date },
        });
      }
    });
    return { saleId, detailId, paymentIds };
  }

  it.skipIf(!url)(
    "conserva historial y concilia indicadores, deuda, variante y devoluciones",
    async () => {
      const old = await createSale(historicalDate, [10000, 5000], true);
      const unpaid = await createSale(new Date());
      const fullyPaid = await createSale(new Date(), [30000]);
      const closed = await createDailyClosureForDate({
        dailySalesDay: yesterday,
        createdByUserId: userId,
        withoutCashCount: true,
        dailySalesId: undefined,
        countedCash: undefined,
        prisma,
        timeZone,
      });
      const endpoint = `/api/sales/${old.saleId}/cancellation`;
      const payload = { reason: "Error de registro", restock: { [old.detailId]: 1 } };
      await request(app).post(endpoint).send(payload).expect(401);
      await request(app).post(endpoint).set(headers(staffId)).send(payload).expect(403);
      await request(app).post(endpoint).set(headers(userId, "other")).send(payload).expect(403);
      if (mode === "shared") {
        const otherBusiness = await getSharedTenantClient(randomUUID());
        expect(await otherBusiness.sale.findUnique({ where: { saleId: old.saleId } })).toBeNull();
      }
      const preview = (await request(app).get(endpoint).set(headers()).expect(200)).body;
      expect(preview).toMatchObject({
        pending: 45000,
        payments: [{ refundedAt: null }, { refundedAt: null }],
      });
      expect(preview.products[0]).toMatchObject({ detailId: old.detailId, maxQuantity: 2 });

      await request(app)
        .post(endpoint)
        .set(headers())
        .send({ ...payload, restock: { [old.detailId]: 3 } })
        .expect(409);
      const previewVersion = preview.previewVersion;
      expect(previewVersion).toMatch(/^[a-f0-9]{64}$/);
      const stale = await request(app)
        .post(endpoint)
        .set(headers())
        .send({ ...payload, previewVersion: "0".repeat(64) })
        .expect(409);
      expect(stale.body.code).toBe("SALE_CHANGED");
      const approved = { ...payload, previewVersion };
      const cancelled = (
        await request(app).post(endpoint).set(headers()).send(approved).expect(200)
      ).body;
      expect(cancelled).toMatchObject({
        saleCancellationReason: payload.reason,
        cancelledBy: { userFirstName: "Admin", userLastName: "QA" },
      });
      const replay = (await request(app).post(endpoint).set(headers()).send(approved).expect(200))
        .body;
      expect(replay).toEqual(cancelled);
      const different = await request(app)
        .post(endpoint)
        .set(headers())
        .send({ ...approved, reason: "Otro motivo" })
        .expect(409);
      expect(different.body.code).toBe("SALE_ALREADY_CANCELLED");
      expect(await prisma.sale.findUnique({ where: { saleId: old.saleId } })).toMatchObject({
        salePendingAmount: 0,
        saleTotal: 60000,
        saleTotalPayments: 15000,
        saleCancelledByUserId: userId,
        saleCancellationReason: "Error de registro",
      });
      expect(await prisma.productStock.findUnique({ where: { productId } })).toMatchObject({
        quantityOnHand: 9,
        averageUnitCost: 5000,
      });
      expect(
        await prisma.inventoryMovement.count({
          where: { referenceId: old.detailId, movementType: "ANULACION_VENTA" },
        }),
      ).toBe(1);
      expect(await prisma.payment.count({ where: { saleId: old.saleId } })).toBe(2);
      expect(await prisma.transactions.count({ where: { transactionType: "SALE_REFUND" } })).toBe(
        0,
      );
      expect((await listGeneralReceivables(prisma, 1, "")).totalPending).toBe(30000);
      expect((await listClothingReceivables(prisma, 1, "")).totalPending).toBe(30000);
      await expect(
        addGeneralSalePayment(prisma, userId, old.saleId, {
          paymentId: randomUUID(),
          paymentAmount: 100,
          paymentMethod: "2",
        }),
      ).rejects.toMatchObject({ code: "SALE_CANCELLED" });
      await request(app).delete(`/api/utils/delete/sale/${old.saleId}`).set(headers()).expect(403);

      const refundEndpoint = `/api/sales/${old.saleId}/refunds`;
      await request(app)
        .post(refundEndpoint)
        .set(headers())
        .send({ paymentId: fullyPaid.paymentIds[0] })
        .expect(400);
      const refunds = await Promise.all([
        request(app).post(refundEndpoint).set(headers()).send({ paymentId: old.paymentIds[0] }),
        request(app).post(refundEndpoint).set(headers()).send({ paymentId: old.paymentIds[0] }),
      ]);
      expect(refunds.some((result) => result.status === 200)).toBe(true);
      expect(refunds.every((result) => [200, 409].includes(result.status))).toBe(true);
      await request(app)
        .post(refundEndpoint)
        .set(headers())
        .send({ paymentId: old.paymentIds[0] })
        .expect(200);
      expect(await prisma.transactions.count({ where: { transactionType: "SALE_REFUND" } })).toBe(
        1,
      );

      const unpaidEndpoint = `/api/sales/${unpaid.saleId}/cancellation`;
      const order = await prisma.workOrder.create({
        data: { saleId: unpaid.saleId, customerId, createdByUserId: userId },
      });
      await request(app)
        .post(unpaidEndpoint)
        .set(headers())
        .send({ reason: "Venta sin pago", restock: {} })
        .expect(409);
      expect(await prisma.sale.findUnique({ where: { saleId: unpaid.saleId } })).toMatchObject({
        saleCancelledAt: null,
      });
      await prisma.workOrder.delete({ where: { workOrderId: order.workOrderId } });
      await request(app)
        .post(unpaidEndpoint)
        .set(headers())
        .send({ reason: "Venta sin pago", restock: {} })
        .expect(200);
      expect((await listGeneralReceivables(prisma, 1, "")).totalPending).toBe(0);
      await prisma.taxDocument.create({
        data: { saleId: fullyPaid.saleId, documentType: "BOLETA", status: "ACCEPTED", folio: 12 },
      });
      const fiscalEndpoint = `/api/sales/${fullyPaid.saleId}/cancellation`;
      await request(app)
        .post(fiscalEndpoint)
        .set(headers())
        .send({ reason: "Venta pagada", restock: {} })
        .expect(409);
      await request(app)
        .post(fiscalEndpoint)
        .set(headers())
        .send({ reason: "Venta pagada", restock: {}, creditNoteFolio: 42 })
        .expect(200);

      const [year, month, day] = today.split("-").map(Number);
      expect(
        (
          await request(app)
            .get(`/api/sales/day/${day}/${month}/${year}`)
            .set(headers())
            .expect(200)
        ).body,
      ).toBe(0);
      const cash = (await request(app).get("/api/transactions/summary").set(headers()).expect(200))
        .body;
      expect(cash).toMatchObject({ cashAvailable: 30000, collectedToday: 20000 });
      expect((await getMonthlySalesReport(month, year, prisma, timeZone)).summary).toMatchObject({
        totalSales: 0,
        transactionCount: 0,
        cancelledCount: 3,
        cancelledTotal: 120000,
      });
      const inventoryReport = await getInventoryMovementsReport(
        { startDate: today, endDate: today, categoryId: undefined },
        prisma,
        timeZone,
      );
      expect(inventoryReport.summary).toMatchObject({ inboundQuantity: 1 });
      expect(inventoryReport.rows).toEqual([
        expect.objectContaining({ movementType: "REPOSICIÓN", quantity: 1 }),
      ]);
      const breakdown = (
        await request(app).get("/api/sales/dashboard/todayIncome").set(headers()).expect(200)
      ).body;
      expect(
        breakdown.find((sale: { saleId: string }) => sale.saleId === old.saleId).netIncome,
      ).toBe(-10000);
      expect(await getDailySaleDetailService(closed.dailySalesId, prisma, timeZone)).toMatchObject({
        totals: { sales: 60000, income: 15000, refunds: 0 },
      });
      const endOfDay = await createDailyClosureForDate({
        dailySalesDay: today,
        createdByUserId: userId,
        countedCash: 30000,
        dailySalesId: undefined,
        withoutCashCount: undefined,
        prisma,
        timeZone,
      });
      expect(endOfDay).toMatchObject({
        dailySalesTotalSales: 0,
        dailySalesNumberOfSales: 0,
        dailySalesTotalIncome: 30000,
        dailySalesTotalRefunds: 10000,
        dailySalesCancelledCount: 3,
        dailySalesCancelledTotal: 120000,
        dailySalesExpectedCash: 30000,
      });
      await request(app)
        .post(refundEndpoint)
        .set(headers())
        .send({ paymentId: old.paymentIds[1] })
        .expect(409);
    },
  );
  it.skipIf(!url)(
    "conciliación histórica en tarjeta y detalle sin depender del saldo guardado",
    async () => {
      const date = businessDayBoundsUtc(addDaysToDateKey(today, -80), timeZone).start;
      const debt = await createSale(date, [10000, 5000]);
      const settled = await createSale(new Date(), [30000]);
      await prisma.sale.update({ where: { saleId: debt.saleId }, data: { salePendingAmount: 0 } });
      await prisma.sale.update({
        where: { saleId: settled.saleId },
        data: { salePendingAmount: 30000 },
      });
      const verify = async (balance: number) => {
        const card = await request(app).get("/api/sales/monthNow").set(headers()).expect(200);
        expect(card.body.salePendingAmount).toBe(balance);
        const detail = await request(app)
          .get("/api/sales/dashboard/pending")
          .set(headers())
          .expect(200);
        expect(detail.body).toEqual(
          balance
            ? [expect.objectContaining({ saleId: debt.saleId, salePendingAmount: balance })]
            : [],
        );
      };
      await verify(15000);
      const input = { paymentAmount: 5000, paymentId: randomUUID(), paymentMethod: "2" } as const;
      await addGeneralSalePayment(prisma, userId, debt.saleId, input, true);
      await addGeneralSalePayment(prisma, userId, debt.saleId, input, true);
      await verify(10000);
      await addGeneralSalePayment(
        prisma,
        userId,
        debt.saleId,
        { ...input, paymentId: randomUUID(), paymentAmount: 10000 },
        true,
      );
      await verify(0);
    },
  );
});
