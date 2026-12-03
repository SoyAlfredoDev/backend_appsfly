import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../src/generated/business/index.js";

const mocks = vi.hoisted(() => {
  const secret = "item-sales-http-tests";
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
const route = "/api/reports/item-sales";
const period = { startDate: "2026-12-01", endDate: "2026-12-02" };
const filters = { ...period, itemId: "demo-1", itemKind: "product" };
const headers = (businessId = "optics-a", userId = "reports-admin") => ({
  Authorization: `Bearer ${jwt.sign({ payload: { id: userId } }, mocks.secret)}`,
  "X-AppsFly-Business-Id": businessId,
});

function detail(kind: "product" | "service", quantity: number, amount: number, id = "demo-1") {
  return {
    saleDetailProductId: kind === "product" ? id : null,
    saleDetailServiceId: kind === "service" ? id : null,
    saleDetailQuantity: quantity,
    saleDetailTotal: amount,
  };
}

function sale(
  saleId: string,
  when: string,
  SaleDetail: ReturnType<typeof detail>[],
  cancelled = false,
) {
  return {
    saleId,
    saleNumber: `V-${saleId}`,
    createdAt: new Date(when),
    saleCancelledAt: cancelled ? new Date(when) : null,
    SaleDetail,
  };
}

function tenantDatabase(label: string, sales: ReturnType<typeof sale>[]) {
  const product = { productId: "demo-1", productName: `Cristal ${label}`, productSKU: "CR-001" };
  const service = { serviceId: "demo-1", serviceName: `Ajuste ${label}`, serviceSKU: "SV-001" };

  function matching(
    detail: ReturnType<typeof sale>["SaleDetail"][number],
    where: Prisma.SaleDetailWhereInput,
  ) {
    return (
      (where.saleDetailProductId === undefined ||
        detail.saleDetailProductId === where.saleDetailProductId) &&
      (where.saleDetailServiceId === undefined ||
        detail.saleDetailServiceId === where.saleDetailServiceId)
    );
  }

  function eligible(row: ReturnType<typeof sale>, where: Prisma.SaleWhereInput) {
    const dates = where.createdAt as { gte: Date; lt: Date };
    return (
      row.saleCancelledAt === where.saleCancelledAt &&
      row.createdAt >= dates.gte &&
      row.createdAt < dates.lt
    );
  }

  const client = {
    product: {
      findFirst: vi.fn(async ({ where }: Prisma.ProductFindFirstArgs) =>
        where?.productId === product.productId ? product : null,
      ),
      findMany: vi.fn(async () => [product]),
    },
    service: {
      findFirst: vi.fn(async ({ where }: Prisma.ServiceFindFirstArgs) =>
        where?.serviceId === service.serviceId ? service : null,
      ),
      findMany: vi.fn(async () => [service]),
    },
    sale: {
      count: vi.fn(
        async ({ where }: { where: Prisma.SaleWhereInput }) =>
          sales.filter(
            (row) =>
              eligible(row, where) &&
              row.SaleDetail.some((line) => matching(line, where.SaleDetail?.some ?? {})),
          ).length,
      ),
      findMany: vi.fn(
        async ({
          where,
          skip,
          take,
          select,
        }: {
          where: Prisma.SaleWhereInput;
          skip: number;
          take: number;
          select: { SaleDetail: { where: Prisma.SaleDetailWhereInput } };
        }) =>
          sales
            .filter(
              (row) =>
                eligible(row, where) &&
                row.SaleDetail.some((line) => matching(line, where.SaleDetail?.some ?? {})),
            )
            .sort(
              (a, b) =>
                b.createdAt.getTime() - a.createdAt.getTime() || b.saleId.localeCompare(a.saleId),
            )
            .slice(skip, skip + take)
            .map((row) => ({
              ...row,
              SaleDetail: row.SaleDetail.filter((line) => matching(line, select.SaleDetail.where)),
            })),
      ),
    },
    saleDetail: {
      aggregate: vi.fn(
        async ({
          where,
        }: {
          where: Prisma.SaleDetailWhereInput & { sale: Prisma.SaleWhereInput };
        }) => {
          const lines = sales
            .filter((row) => eligible(row, where.sale))
            .flatMap((row) => row.SaleDetail.filter((line) => matching(line, where)));
          return {
            _sum: {
              saleDetailQuantity: lines.reduce((sum, line) => sum + line.saleDetailQuantity, 0),
              saleDetailTotal: lines.reduce((sum, line) => sum + line.saleDetailTotal, 0),
            },
          };
        },
      ),
    },
  };

  return {
    ...client,
    $transaction: async (callback: (tx: typeof client) => unknown, options: object) => {
      expect(options).toEqual({ isolationLevel: "RepeatableRead" });
      return callback(client);
    },
  };
}

describe("reporte de ventas por producto o servicio", () => {
  let optics: ReturnType<typeof tenantDatabase>;

  beforeEach(() => {
    vi.clearAllMocks();
    optics = tenantDatabase("Óptica", [
      sale("01", "2026-12-01T03:00:00.000Z", [
        detail("product", 2, 16000),
        detail("product", 1, 6000),
        detail("service", 1, 30000),
        detail("product", 1, 15000, "otro"),
      ]),
      sale("02", "2026-12-03T02:59:59.999Z", [detail("product", 4, 32000)]),
      sale("03", "2026-12-03T03:00:00.000Z", [detail("product", 2, 20000)]),
      sale("04", "2026-12-01T02:59:59.999Z", [detail("product", 1, 8000)]),
      sale("05", "2026-12-02T20:00:00.000Z", [detail("product", 3, 24000)], true),
      sale("06", "2026-12-02T20:00:00.000Z", [detail("product", 1, 0)]),
    ]);
    const general = tenantDatabase("General", [
      sale("99", "2026-12-02T12:00:00Z", [detail("product", 1, 1000)]),
    ]);
    const membership = (id: string, role = "ADMIN") => ({
      userBusinessBusinessId: id,
      userBusinessRole: role,
      Business: { businessStatus: "ACTIVE" },
    });
    mocks.memberships.mockImplementation(async (userId: string) =>
      userId === "seller"
        ? [membership("optics-a", "SELLER")]
        : [membership("optics-a"), membership("general-b")],
    );
    mocks.placement.mockImplementation(async (id: string) =>
      id === "optics-a" ? optics : general,
    );
  });

  it("agrupa por venta, incluye los límites locales y suma solo los ítems de ventas vigentes", async () => {
    const result = await request(app).get(route).set(headers()).query(filters);
    expect(result.status).toBe(200);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.body).toMatchObject({
      reportType: "item-sales",
      item: { kind: "product", sku: "CR-001" },
      totals: { saleCount: 3, quantity: 8, amount: 54000 },
      rows: [
        { saleNumber: "V-02", quantity: 4, amount: 32000 },
        { saleNumber: "V-06", quantity: 1, amount: 0 },
        { saleNumber: "V-01", quantity: 3, amount: 22000 },
      ],
    });
  });

  it("distingue un servicio de un producto aunque compartan identificador", async () => {
    const result = await request(app)
      .get(route)
      .set(headers())
      .query({ ...filters, itemKind: "service" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      item: { kind: "service" },
      totals: { saleCount: 1, quantity: 1, amount: 30000 },
      rows: [{ saleNumber: "V-01", quantity: 1, amount: 30000 }],
    });
  });

  it("pagina el detalle y conserva los totales de todo el período", async () => {
    const paged = tenantDatabase(
      "General",
      Array.from({ length: 27 }, (_, index) =>
        sale(String(index).padStart(2, "0"), "2026-12-02T12:00:00Z", [detail("product", 2, 4500)]),
      ),
    );
    mocks.placement.mockResolvedValueOnce(paged);
    const result = await request(app)
      .get(route)
      .set(headers())
      .query({ ...filters, page: 2 });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      pagination: { page: 2, totalPages: 2 },
      totals: { saleCount: 27, quantity: 54, amount: 121500 },
      rows: [{ saleNumber: "V-01" }, { saleNumber: "V-00" }],
    });
  });

  it("mantiene catálogo y ventas dentro del negocio autorizado", async () => {
    const [catalog, result] = await Promise.all([
      request(app).get(`${route}/catalog`).set(headers()).query({ q: "CR-001" }),
      request(app).get(route).set(headers("general-b")).query(filters),
    ]);
    expect(catalog.status).toBe(200);
    expect(catalog.body.items[0]).toMatchObject({ name: "Cristal Óptica", sku: "CR-001" });
    expect(optics.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { productName: { contains: "CR-001", mode: "insensitive" } },
            { productSKU: { contains: "CR-001", mode: "insensitive" } },
          ],
        },
      }),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      item: { name: "Cristal General" },
      totals: { saleCount: 1, quantity: 1, amount: 1000 },
      rows: [{ saleNumber: "V-99" }],
    });
    const denied = await request(app).get(route).set(headers("foreign")).query(filters);
    expect(denied.status).toBe(403);
    const seller = await request(app)
      .get(`${route}/catalog`)
      .set(headers("optics-a", "seller"))
      .query({ q: "cristal" });
    expect(seller.status).toBe(403);
  });

  it("distingue filtros inválidos, ítem inexistente y período sin ventas", async () => {
    const [invalid, inverted, missing, empty] = await Promise.all([
      request(app)
        .get(route)
        .set(headers())
        .query({ ...filters, startDate: "2026-02-30" }),
      request(app)
        .get(route)
        .set(headers())
        .query({ ...filters, startDate: "2026-12-03" }),
      request(app)
        .get(route)
        .set(headers())
        .query({ ...filters, itemId: "other" }),
      request(app)
        .get(route)
        .set(headers())
        .query({ ...filters, startDate: "2026-10-01", endDate: "2026-10-31" }),
    ]);
    expect(invalid.body.code).toBe("INVALID_ITEM_SALES_FILTER");
    expect(inverted.body.code).toBe("INVALID_DATE_ORDER");
    expect(missing.status).toBe(404);
    expect(empty.body).toMatchObject({
      totals: { saleCount: 0, quantity: 0, amount: 0 },
      rows: [],
    });
  });
});
