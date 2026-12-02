import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const secret = "customer-purchases-http-tests";
  process.env.TOKEN_SECRET = secret;
  return { secret, memberships: vi.fn(), placement: vi.fn() };
});

vi.mock("../services/userBusinessService.js", () => ({
  getUserBusinessById: mocks.memberships,
  assertUserBelongsToBusiness: vi.fn(),
}));
vi.mock("../db.js", () => ({ getPrismaForBusinessId: mocks.placement }));
vi.mock("../libs/getBusinessTimezone.js", () => ({
  getBusinessTimezoneById: async () => "America/Santiago",
}));

import reportsRouter from "../routes/reports.routes.js";

const app = express();
app.use("/api", reportsRouter);

const route = "/api/reports/customer-purchases";
const period = { startDate: "2025-01-01", endDate: "2025-12-31" };
const headers = (userId: string, activeBusiness?: string) => ({
  Authorization: `Bearer ${jwt.sign({ payload: { id: userId } }, mocks.secret)}`,
  ...(activeBusiness ? { "X-AppsFly-Business-Id": activeBusiness } : {}),
});

function membership(id: string, businessType: string, role = "ADMIN") {
  return {
    userBusinessBusinessId: id,
    userBusinessRole: role,
    Business: { businessStatus: "ACTIVE", businessType },
  };
}

function customer(id: string, firstName: string, lastName: string, rut: string | null = null) {
  return {
    customerId: id,
    customerFirstName: firstName,
    customerLastName: lastName,
    customerDocumentType: "rut",
    customerDocumentNumber: rut,
    customerCodePhoneNumber: "+56",
    customerPhoneNumber: null as string | null,
    isWalkIn: false,
  };
}

function sale(buyer: ReturnType<typeof customer>, when: string, total: number) {
  return {
    customer: buyer,
    createdAt: new Date(when),
    saleTotal: total,
    saleCancelledAt: null as Date | null,
    saleComment: null as string | null,
    WorkOrder: [] as { workOrderNumber: string | null }[],
  };
}

type DateCondition = { gte: Date; lt?: Date; lte: Date };
type SaleCondition = { saleCancelledAt: null; createdAt: DateCondition };
type FixtureTransaction = {
  sale: {
    findMany: (args: {
      where: SaleCondition & { saleTotal: { gt: number }; customer: { isWalkIn: boolean } };
    }) => Promise<ReturnType<typeof sale>[]>;
  };
  customer: {
    findMany: (args: {
      where: { isWalkIn: boolean; Sale: { some: SaleCondition } };
    }) => Promise<ReturnType<typeof customer>[]>;
  };
};

function matchesDate(value: Date, { gte, lt, lte }: DateCondition) {
  return value >= gte && value <= lte && (!lt || value < lt);
}

function tenantDatabase(sales: ReturnType<typeof sale>[]) {
  const findSales = vi.fn<FixtureTransaction["sale"]["findMany"]>(async ({ where }) =>
    sales
      .filter(
        (row) =>
          row.saleCancelledAt === where.saleCancelledAt &&
          row.saleTotal > where.saleTotal.gt &&
          row.customer.isWalkIn === where.customer.isWalkIn &&
          matchesDate(row.createdAt, where.createdAt),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
  );
  const findCustomers = vi.fn<FixtureTransaction["customer"]["findMany"]>(async ({ where }) =>
    sales
      .filter(
        (row) =>
          row.saleCancelledAt === where.Sale.some.saleCancelledAt &&
          row.customer.isWalkIn === where.isWalkIn &&
          matchesDate(row.createdAt, where.Sale.some.createdAt),
      )
      .map((row) => row.customer),
  );
  return {
    $transaction: async (callback: (tx: FixtureTransaction) => unknown) =>
      callback({ sale: { findMany: findSales }, customer: { findMany: findCustomers } }),
    findSales,
    findCustomers,
  };
}

describe("reporte de compras de clientes", () => {
  const optics = membership("optics-fixture", "optics");
  const general = membership("general-fixture", "general");
  const ana = {
    ...customer("ana", "Ana", "López", "10.000.000-8"),
    customerPhoneNumber: "912345678",
  };
  const anaDuplicate = customer("ana-duplicate", "Ana", "López", "100000008");
  const luz = customer("luz", "Luz", "Pérez");
  const camila = {
    ...customer("camila", "Camila", "Rojas", "11.111.112-8"),
    customerPhoneNumber: "998765432",
  };
  const ambiguous = {
    ...customer("camila-other", "Camila", "Rojas", "11.111.113-6"),
    customerPhoneNumber: "+56 998765432",
  };
  const julia = customer("julia", "Julia", "Correa", "14.000.000-3");
  const mario = customer("mario", "Mario", "Vega", "14.000.000-3");
  const walkIn = { ...customer("walk-in", "Consumidor", "Final"), isWalkIn: true };
  const oldAna = sale(ana, "2025-01-01T03:00:00Z", 8000);
  const latestAna = {
    ...sale(anaDuplicate, "2026-01-01T00:00:00Z", 30000),
    WorkOrder: [{ workOrderNumber: "0004" }],
    saleComment: "OT 9999",
  };
  const latestLuz = {
    ...sale(luz, "2025-12-31T19:00:00Z", 12000),
    saleComment: "Compra confirmada. O.T.: 00142. Boleta: 9231",
  };
  const opticsSales = [
    oldAna,
    latestAna,
    latestLuz,
    sale(ana, "2026-01-01T03:00:00Z", 45000),
    sale(camila, "2025-11-15T18:00:00Z", 20000),
    sale(ambiguous, "2026-01-05T18:00:00Z", 50000),
    sale(julia, "2025-11-01T18:00:00Z", 10000),
    sale(mario, "2025-10-01T18:00:00Z", 10000),
    sale(walkIn, "2025-11-01T18:00:00Z", 12000),
    { ...sale(luz, "2026-02-01T00:00:00Z", 25000), saleCancelledAt: new Date() },
    { ...sale(luz, "2026-01-01T01:00:00Z", 60000), saleCancelledAt: new Date() },
    sale(luz, "2027-02-01T00:00:00Z", 25000),
  ];

  let opticsDb: ReturnType<typeof tenantDatabase>;
  let generalDb: ReturnType<typeof tenantDatabase>;

  beforeEach(() => {
    vi.setSystemTime(new Date("2026-12-02T17:00:00Z"));
    vi.clearAllMocks();
    opticsDb = tenantDatabase(opticsSales);
    generalDb = tenantDatabase([
      sale(customer("ana", "Elena", "Uribe", "100000008"), "2025-12-01T18:00:00Z", 9900),
    ]);
    mocks.memberships.mockImplementation(async (id: string) => {
      if (id === "optics-admin") return [optics];
      if (id === "general-admin") return [general];
      if (id === "multi-admin") return [optics, general];
      return [optics, membership("general-fixture", "general", "SELLER")];
    });
    mocks.placement.mockImplementation(async (id: string) =>
      id === "optics-fixture" ? opticsDb : generalDb,
    );
  });
  afterAll(() => vi.useRealTimers());

  it("descarga una fila por cliente con su última compra dentro de las fechas locales", async () => {
    const result = await request(app)
      .get(route)
      .set(headers("optics-admin"))
      .query({ ...period, excludeRepurchases: false });

    expect(result.status).toBe(200);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.body).toMatchObject({
      reportType: "customer-purchases",
      period,
      includeWorkOrder: true,
      excludedRepurchases: 0,
      rows: [
        {
          firstName: "Ana",
          lastName: "López",
          phone: "+56 912345678",
          purchaseDate: "2025-12-31",
          workOrder: "0004",
          amount: 30000,
        },
        { firstName: "Luz", purchaseDate: "2025-12-31", workOrder: "00142", amount: 12000 },
        { firstName: "Camila", workOrder: null },
      ],
      review: [{ firstName: "Julia" }, { firstName: "Mario" }],
    });
    expect(opticsDb.findCustomers).not.toHaveBeenCalled();
    expect(JSON.stringify(result.body)).not.toContain("10.000.000-8");
    expect(JSON.stringify(result.body)).not.toContain("Boleta: 9231");
  });

  it("excluye la recompra por RUT bajo otra ficha desde el día siguiente y conserva ventas anuladas fuera del cruce", async () => {
    const result = await request(app)
      .get(route)
      .set(headers("optics-admin"))
      .query({ ...period, excludeRepurchases: true });
    expect(result.status).toBe(200);
    expect(result.body.excludedRepurchases).toBe(1);
    expect(result.body.rows).toEqual([expect.objectContaining({ firstName: "Luz" })]);
    expect(result.body.review.map((row: { firstName: string }) => row.firstName)).toEqual([
      "Camila",
      "Julia",
      "Mario",
    ]);
    expect(opticsDb.findCustomers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isWalkIn: false,
          Sale: {
            some: {
              saleCancelledAt: null,
              createdAt: {
                gte: new Date("2026-01-01T03:00:00Z"),
                lte: new Date("2026-12-02T17:00:00Z"),
              },
            },
          },
        },
      }),
    );
  });

  it("reconoce ambas fechas del rango inclusive, incluido un único día", async () => {
    const result = await request(app)
      .get(route)
      .set(headers("optics-admin"))
      .query({ startDate: "2025-01-01", endDate: "2025-01-01" });
    expect(result.status).toBe(200);
    expect(result.body.rows).toEqual([
      expect.objectContaining({ firstName: "Ana", purchaseDate: "2025-01-01", amount: 8000 }),
    ]);
  });

  it("aísla ambos negocios simultáneamente aunque coincidan el ID y RUT del cliente", async () => {
    const [a, b] = await Promise.all([
      request(app).get(route).set(headers("multi-admin", "optics-fixture")).query(period),
      request(app).get(route).set(headers("multi-admin", "general-fixture")).query(period),
    ]);
    expect(a.status).toBe(200);
    expect(a.body.rows.map((row: { firstName: string }) => row.firstName)).toEqual([
      "Ana",
      "Luz",
      "Camila",
    ]);
    expect(b.status).toBe(200);
    expect(b.body.includeWorkOrder).toBe(false);
    expect(b.body.rows).toEqual([expect.objectContaining({ firstName: "Elena", workOrder: null })]);
  });

  it("bloquea otra empresa no autorizada y el acceso con rol vendedor", async () => {
    const otherTenant = await request(app)
      .get(route)
      .set(headers("general-admin", "optics-fixture"))
      .query(period);
    expect(otherTenant.status).toBe(403);
    expect(otherTenant.body.code).toBe("TENANT_FORBIDDEN");
    expect(mocks.placement).not.toHaveBeenCalled();

    const seller = await request(app)
      .get(route)
      .set(headers("seller-general", "general-fixture"))
      .query(period);
    expect(seller.status).toBe(403);
    expect(generalDb.findSales).not.toHaveBeenCalled();
    expect((await request(app).get(route).query(period)).status).toBe(401);
  });

  it.each([
    [{ ...period, endDate: "2025-02-30" }, "INVALID_CUSTOMER_PURCHASES_FILTER"],
    [{ ...period, excludeRepurchases: "x" }, "INVALID_CUSTOMER_PURCHASES_FILTER"],
    [{ startDate: "2026-01-01", endDate: "2025-12-31" }, "INVALID_DATE_ORDER"],
  ])("informa el error de filtros sin leer ventas: %j", async (query, code) => {
    const result = await request(app).get(route).set(headers("optics-admin")).query(query);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe(code);
    expect(opticsDb.findSales).not.toHaveBeenCalled();
  });
});
