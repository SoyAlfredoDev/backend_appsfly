import type { Prisma } from "../../src/generated/business/index.js";

type ClosedSaleAmounts = {
  SaleDetail: { saleDetailTotal: number }[];
  Payment: { paymentAmount: number }[];
};

export function closedSalesWhere(
  start: Date,
  endExclusive: Date,
  web = false,
): Prisma.SaleWhereInput {
  return {
    saleChannel: web ? "WEB" : { not: "WEB" },
    createdAt: { gte: start, lt: endExclusive },
    OR: [{ saleCancelledAt: null }, { saleCancelledAt: { gte: endExclusive } }],
  };
}

export function closedSaleAmounts(sale: ClosedSaleAmounts) {
  const total = sale.SaleDetail.reduce((sum, detail) => sum + detail.saleDetailTotal, 0);
  const paid = sale.Payment.reduce((sum, payment) => sum + payment.paymentAmount, 0);
  return { total, paid, pending: Math.max(0, total - paid) };
}

export function savedPendingSalesBalance(closure: {
  dailySalesDetailIncome?: Prisma.JsonValue | null;
  dailySalesTotalSales?: number | null;
  dailySalesTotalIncome?: number | null;
}) {
  const detail = closure.dailySalesDetailIncome;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    if (typeof detail.pendingSalesBalance === "number") return detail.pendingSalesBalance;
  }
  return (closure.dailySalesTotalSales ?? 0) - (closure.dailySalesTotalIncome ?? 0);
}
