import { Prisma, type PrismaClient } from "../../src/generated/business/index.js";

// Aggregate each side separately: joining raw lines to payments multiplies both sums.
const outstanding = Prisma.sql`
  WITH details AS (
    SELECT "saleId", SUM("saleDetailTotal") AS total FROM "SaleDetail" GROUP BY "saleId"
  ), payments AS (
    SELECT "saleId", SUM("paymentAmount") AS paid FROM "Payment" GROUP BY "saleId"
  ), outstanding AS (
    SELECT s."saleId", d.total - COALESCE(p.paid, 0) AS balance
    FROM "Sale" s JOIN details d USING ("saleId")
    LEFT JOIN payments p USING ("saleId")
    WHERE s."saleCancelledAt" IS NULL AND d.total > COALESCE(p.paid, 0)
  )
`;

export async function outstandingTotal(prisma: PrismaClient) {
  const [row] = await prisma.$queryRaw<{ total: bigint }[]>(
    Prisma.sql`${outstanding} SELECT COALESCE(SUM(balance), 0)::bigint AS total FROM outstanding`,
  );
  return Number(row.total);
}

export async function outstandingSales<T extends Prisma.SaleInclude>(
  prisma: PrismaClient,
  include: T,
) {
  return prisma.$transaction(
    async (tx) => {
      const ids = await tx.$queryRaw<{ saleId: string }[]>(
        Prisma.sql`${outstanding} SELECT "saleId" FROM outstanding`,
      );
      if (!ids.length) return [];
      return tx.sale.findMany({
        where: { saleId: { in: ids.map((row) => row.saleId) } },
        include,
        orderBy: { createdAt: "desc" },
      });
    },
    { isolationLevel: "RepeatableRead" },
  );
}
