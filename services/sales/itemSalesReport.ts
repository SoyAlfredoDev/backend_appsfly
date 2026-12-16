import { businessDateRangeBoundsUtc } from "../../libs/businessTimezone.js";
import type { Prisma, PrismaClient } from "../../src/generated/business/index.js";

export type ReportItemKind = "product" | "service";

export type ReportItem = {
  id: string;
  kind: ReportItemKind;
  name: string;
  sku: string;
};

const productSelect = {
  productId: true,
  productName: true,
  productSKU: true,
} satisfies Prisma.ProductSelect;

const serviceSelect = {
  serviceId: true,
  serviceName: true,
  serviceSKU: true,
} satisfies Prisma.ServiceSelect;

const productToItem = (
  product: Prisma.ProductGetPayload<{ select: typeof productSelect }>,
): ReportItem => ({
  id: product.productId,
  kind: "product",
  name: product.productName,
  sku: product.productSKU,
});

const serviceToItem = (
  service: Prisma.ServiceGetPayload<{ select: typeof serviceSelect }>,
): ReportItem => ({
  id: service.serviceId,
  kind: "service",
  name: service.serviceName,
  sku: service.serviceSKU,
});

const searchLimit = 15;
const pageSize = 25;

export async function searchItemSalesCatalog(prisma: PrismaClient, query: string) {
  const matching = { contains: query, mode: "insensitive" } as const;
  const [products, services] = await Promise.all([
    prisma.product.findMany({
      where: { OR: [{ productName: matching }, { productSKU: matching }] },
      select: productSelect,
      orderBy: [{ productName: "asc" }, { productSKU: "asc" }],
      take: searchLimit + 1,
    }),
    prisma.service.findMany({
      where: { OR: [{ serviceName: matching }, { serviceSKU: matching }] },
      select: serviceSelect,
      orderBy: [{ serviceName: "asc" }, { serviceSKU: "asc" }],
      take: searchLimit + 1,
    }),
  ]);

  return {
    items: [
      ...products.slice(0, searchLimit).map(productToItem),
      ...services.slice(0, searchLimit).map(serviceToItem),
    ],
    hasMore: products.length > searchLimit || services.length > searchLimit,
  };
}

type ReportFilters = {
  itemId: string;
  itemKind: ReportItemKind;
  channel?: "WEB" | "PHYSICAL";
  startDate: string;
  endDate: string;
  page: number;
  timeZone: string;
};

export function getItemSalesReport(
  prisma: PrismaClient,
  { channel, itemId, itemKind, startDate, endDate, page, timeZone }: ReportFilters,
) {
  const { start, endExclusive } = businessDateRangeBoundsUtc(startDate, endDate, timeZone);
  const itemWhere: Prisma.SaleDetailWhereInput =
    itemKind === "product" ? { saleDetailProductId: itemId } : { saleDetailServiceId: itemId };
  const validSale: Prisma.SaleWhereInput = {
    createdAt: { gte: start, lt: endExclusive },
    saleCancelledAt: null,
    ...(channel ? { saleChannel: channel === "WEB" ? "WEB" : { not: "WEB" } } : {}),
  };
  const matchingSales: Prisma.SaleWhereInput = {
    ...validSale,
    SaleDetail: { some: itemWhere },
  };

  return prisma.$transaction(
    async (transaction) => {
      const product =
        itemKind === "product"
          ? await transaction.product.findFirst({
              where: { productId: itemId },
              select: productSelect,
            })
          : null;
      const service =
        itemKind === "service"
          ? await transaction.service.findFirst({
              where: { serviceId: itemId },
              select: serviceSelect,
            })
          : null;
      const item = product ? productToItem(product) : service ? serviceToItem(service) : null;
      if (!item) return null;

      const [saleCount, aggregate] = await Promise.all([
        transaction.sale.count({ where: matchingSales }),
        transaction.saleDetail.aggregate({
          where: { ...itemWhere, sale: validSale },
          _sum: { saleDetailQuantity: true, saleDetailTotal: true },
        }),
      ]);
      const totalPages = Math.max(1, Math.ceil(saleCount / pageSize));
      const pageNumber = Math.min(page, totalPages);
      const sales = saleCount
        ? await transaction.sale.findMany({
            where: matchingSales,
            orderBy: [{ createdAt: "desc" }, { saleId: "desc" }],
            skip: (pageNumber - 1) * pageSize,
            take: pageSize,
            select: {
              saleId: true,
              saleNumber: true,
              saleChannel: true,
              createdAt: true,
              SaleDetail: {
                where: itemWhere,
                select: { saleDetailQuantity: true, saleDetailTotal: true },
              },
            },
          })
        : [];

      return {
        reportType: "item-sales" as const,
        item,
        period: { startDate, endDate, timeZone },
        totals: {
          saleCount,
          quantity: aggregate._sum.saleDetailQuantity ?? 0,
          amount: aggregate._sum.saleDetailTotal ?? 0,
        },
        pagination: { page: pageNumber, totalPages },
        rows: sales.map(({ saleId, saleChannel, saleNumber, createdAt, SaleDetail }) => ({
          saleId,
          saleNumber,
          saleChannel,
          createdAt: createdAt.toISOString(),
          quantity: SaleDetail.reduce((sum, line) => sum + line.saleDetailQuantity, 0),
          amount: SaleDetail.reduce((sum, line) => sum + line.saleDetailTotal, 0),
        })),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
