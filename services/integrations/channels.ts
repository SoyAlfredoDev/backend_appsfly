import { randomUUID } from "node:crypto";
import type { PrismaClient, Prisma } from "../../src/generated/business/index.js";
import {
  businessInstantDateKey,
  businessDayBoundsUtc,
  businessMonthBoundsUtc,
} from "../../libs/businessTimezone.js";
import { buildDailyClosurePayload } from "../dailySalesClosureService.js";
import { serializable } from "../sales/generalSales.js";
import { hash, IntegrationError } from "./operations.js";
import { catalog } from "./shop.js";
import { reservations } from "./shopStock.js";

export async function channelTotals(db: PrismaClient, tz: string) {
  const today = businessInstantDateKey(new Date(), tz)!;
  const [year, month] = today.split("-").map(Number);
  async function totals({ start, endExclusive }: { start: Date; endExclusive: Date }) {
    const rows = await db.sale.groupBy({
      by: ["saleChannel"],
      where: { saleCancelledAt: null, createdAt: { gte: start, lt: endExclusive } },
      _sum: { saleTotal: true },
    });
    const result = { physical: 0, web: 0 };
    for (const row of rows)
      result[row.saleChannel === "WEB" ? "web" : "physical"] += row._sum.saleTotal ?? 0;
    return result;
  }
  return {
    day: await totals(businessDayBoundsUtc(today, tz)),
    month: await totals(businessMonthBoundsUtc(year, month, tz)),
  };
}

export async function stockSettings(tx: Prisma.TransactionClient, businessId: string) {
  const products = await catalog(tx, businessId);
  const held = await reservations(tx);
  const stocks = await tx.productStock.findMany({
    where: { productId: { in: products.map((p) => p.productId) } },
  });
  const byId = new Map(stocks.map((s) => [s.productId, s]));
  return products.flatMap((p) => {
    const s = byId.get(p.productId);
    return s
      ? [
          {
            sku: p.sku,
            name: p.name,
            id: s.productId,
            total: s.quantityOnHand,
            allocation: s.webAllocation,
            held: held.get(s.productId) ?? 0,
            version: s.version,
          },
        ]
      : [];
  });
}
export function allocate(db: PrismaClient, businessId: string, input: Record<string, unknown>) {
  return serializable(db, async (tx) => {
    const item = (await stockSettings(tx, businessId)).find((i) => i.id === input.id);
    if (!item || item.version !== input.version)
      throw new IntegrationError(
        409,
        "STOCK_CHANGED",
        "Actualiza el inventario antes de continuar.",
      );
    const n = input.allocation;
    if (
      n !== null &&
      (typeof n !== "number" || !Number.isSafeInteger(n) || n < item.held || n > item.total)
    )
      throw new IntegrationError(
        400,
        "INVALID_ALLOCATION",
        "Revisa las unidades disponibles y reservadas.",
      );
    const { count } = await tx.productStock.updateMany({
      where: { productId: item.id, version: item.version },
      data: { webAllocation: n, version: { increment: 1 } },
    });
    if (!count) throw new IntegrationError(409, "STOCK_CHANGED", "Actualiza el inventario.");
    return stockSettings(tx, businessId);
  });
}

export async function closeWebDays(db: PrismaClient, tz: string, keyId: string, now = new Date()) {
  const today = businessInstantDateKey(now, tz);
  const { start } = businessDayBoundsUtc(today, tz);
  const days = await db.$queryRaw<{ day: string }[]>`
 WITH activity AS (
 SELECT "createdAt" AS at_time FROM "Sale" WHERE "saleChannel"='WEB'
 UNION ALL SELECT "saleCancelledAt" FROM "Sale" WHERE "saleChannel"='WEB'
 UNION ALL SELECT p."createdAt" FROM "Payment" p JOIN "Sale" s USING ("saleId") WHERE s."saleChannel"='WEB'
 UNION ALL SELECT t."createdAt" FROM "Transactions" t JOIN "Payment" p ON p."paymentId"=t."transactionRecordId" JOIN "Sale" s USING ("saleId") WHERE s."saleChannel"='WEB' AND t."transactionType"='SALE_REFUND'
 ), days AS (SELECT DISTINCT to_char((at_time AT TIME ZONE 'UTC') AT TIME ZONE ${tz},'YYYY-MM-DD') AS day FROM activity WHERE at_time<${start})
 SELECT day FROM days WHERE NOT EXISTS (SELECT 1 FROM "IntegrationOperation" WHERE kind='shop:closure' AND "externalId"=day) ORDER BY day`;
  for (const { day } of days)
    await serializable(db, async (tx) => {
      const d = await buildDailyClosurePayload(day, keyId, tx, randomUUID(), tz, true);
      const result = {
        day,
        sales: d.dailySalesTotalSales,
        count: d.dailySalesNumberOfSales,
        income: d.dailySalesTotalIncome,
        refunds: d.dailySalesTotalRefunds,
        cancelled: d.dailySalesCancelledCount,
        cancelledAmount: d.dailySalesCancelledTotal,
        methods: d.dailySalesDetailIncome,
      };
      await tx.integrationOperation.createMany({
        data: [
          {
            id: randomUUID(),
            kind: "shop:closure",
            externalId: day,
            keyId,
            result,
            digest: hash(JSON.stringify(result)),
          },
        ],
        skipDuplicates: true,
      });
    });
}
