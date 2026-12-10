import jwt from "jsonwebtoken";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSaleEditability } from "../services/sales/saleEditService.js";

const mocks = vi.hoisted(() => ({ memberships: vi.fn(), findMany: vi.fn(), count: vi.fn() }));
vi.mock("../services/userBusinessService.js", async (original) => ({
  ...(await original<object>()),
  getUserBusinessById: mocks.memberships,
}));
vi.mock("../services/businessService.js", async (original) => ({
  ...(await original<object>()),
  getBusinessByIdService: vi.fn().mockResolvedValue({ businessType: "optics" }),
}));
vi.mock("../db.js", async (original) => ({
  ...(await original<object>()),
  getPrismaForBusinessId: async () => ({
    sale: { findMany: mocks.findMany, count: mocks.count },
    purchase: {
      findMany: async () => [purchase],
      findUnique: async () => purchase,
    },
    quotation: {
      findMany: async () => [quotation],
      findUnique: async () => quotation,
    },
  }),
}));
vi.mock("../libs/getBusinessTimezone.js", () => ({
  getBusinessTimezoneById: async (tenant: string) =>
    tenant === "santiago" ? "America/Santiago" : "UTC",
}));

vi.stubEnv("TOKEN_SECRET", "sale-dates-http-test-secret");
const { default: app } = await import("../app.js");
const token = jwt.sign({ payload: { id: "seller" } }, "sale-dates-http-test-secret");
const purchase = {
  purchaseId: "qa-purchase",
  createdAt: new Date("2026-12-10T00:00:00Z"),
  PurchaseDetail: [{ purchaseDetailTotal: 20000 }],
};
const quotation = {
  quotationId: "qa-quotation",
  createdAt: new Date("2026-12-10T00:00:00Z"),
  QuotationDetail: [{ quotationDetailTotal: 20000 }],
};

const rows = [
  { saleId: "next-day", saleNumber: "V-03", createdAt: new Date("2026-12-10T03:00:00Z") },
  { saleId: "late-sale", saleNumber: "V-02", createdAt: new Date("2026-12-10T02:05:03.216Z") },
  { saleId: "utc-midnight", saleNumber: "V-01", createdAt: new Date("2026-12-10T00:00:00Z") },
].map((row) => ({
  ...row,
  Payment: [{ paymentAmount: 20000 }],
  SaleDetail: [{ saleDetailTotal: 20000 }],
  saleCancelledAt: null,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T02:30:00Z"));
  mocks.memberships.mockResolvedValue(
    ["santiago", "utc"].map((id) => ({
      userBusinessBusinessId: id,
      userBusinessRole: "ADMIN",
      Business: { businessStatus: "ACTIVE" },
    })),
  );
  mocks.count.mockResolvedValue(rows.length);
  mocks.findMany.mockImplementation(async ({ where }) =>
    rows.filter(({ createdAt }) =>
      where.createdAt ? createdAt >= where.createdAt.gte && createdAt < where.createdAt.lt : true,
    ),
  );
});

afterEach(() => vi.useRealTimers());

const get = (route: string, business: string) =>
  request(app)
    .get(route)
    .set("Authorization", `Bearer ${token}`)
    .set("X-AppsFly-Business-Id", business);

it.each(["/api/sales", "/api/sales/dashboard/month"])(
  "formats all sales using the tenant timezone in %s",
  async (route) => {
    for (const [tenant, labels] of [
      ["santiago", ["10-12-2026", "09-12-2026", "09-12-2026"]],
      ["utc", ["10-12-2026", "10-12-2026", "10-12-2026"]],
    ] as const) {
      const { body } = await get(route, tenant).expect(200);
      const sales = Array.isArray(body) ? body : body.rows;
      expect(sales).toMatchObject(
        rows.map(({ createdAt, saleNumber }, index) => ({
          saleDate: labels[index],
          saleNumber,
          createdAt: createdAt.toISOString(),
          saleTotal: 20000,
          salePendingAmount: 0,
        })),
      );
    }
  },
);

it("uses the same local-day boundary when selecting and labeling today's sales", async () => {
  const result = await get("/api/sales/dashboard/today", "santiago").expect(200);
  expect(result.body).toMatchObject([
    { saleNumber: "V-02", saleDate: "09-12-2026" },
    { saleNumber: "V-01", saleDate: "09-12-2026" },
  ]);
  expect(mocks.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        createdAt: {
          gte: new Date("2026-12-09T03:00:00Z"),
          lt: new Date("2026-12-10T03:00:00Z"),
        },
        saleCancelledAt: null,
      },
    }),
  );
});

it("keeps the previous operating day at the instant UTC reaches midnight", async () => {
  vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
  const result = await get("/api/sales/dashboard/today", "santiago").expect(200);
  expect(result.body.map(({ saleDate }: { saleDate: string }) => saleDate)).toEqual([
    "09-12-2026",
    "09-12-2026",
  ]);
  expect(
    getSaleEditability(rows[2], { today: "2026-12-11", timeZone: "America/Santiago" }),
  ).toMatchObject({ allowed: false, reason: "SALE_TOO_OLD", saleDate: "2026-12-09" });
});

it.each([
  ["/api/purchases", "purchaseDate"],
  ["/api/purchases/provider/qa-provider", "purchaseDate"],
  ["/api/purchases/qa-purchase", "purchaseDate"],
  ["/api/quotations", "quotationDate"],
  ["/api/quotations/qa-quotation", "quotationDate"],
])("keeps the local midnight boundary when reading %s", async (route, field) => {
  const { body } = await get(route, "santiago").expect(200);
  expect(Array.isArray(body) ? body[0] : body).toMatchObject({
    [field]: "09-12-2026",
    createdAt: "2026-12-10T00:00:00.000Z",
  });
});
