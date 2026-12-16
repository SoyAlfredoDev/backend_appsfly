import type { Prisma } from "../../src/generated/business/index.js";

export const shopEnabled = () =>
  ["development", "test"].includes(process.env.NODE_ENV ?? "") &&
  !process.env.VERCEL &&
  process.env.SHOP_PILOT === "sandbox";
export const orderKind = "shop:order";
export const ttl = 15 * 60_000;
export type Order = {
  reference: string;
  customer: string;
  lines: { sku: string; productId: string; quantity: number; unitPrice: number }[];
  total: number;
  expires: number;
  state: "reserved" | "queued" | "review" | "cancelled" | "synced";
  attempts: number;
  payment?: string;
  saleId?: string;
  error?: string;
  retryAt?: number;
};

export async function reservations(tx: Prisma.TransactionClient) {
  const held = new Map<string, number>();
  if (!shopEnabled()) return held;
  const rows = await tx.integrationOperation.findMany({
    where: { kind: orderKind, createdAt: { gte: new Date(Date.now() - ttl - 60000) } },
    select: { result: true },
  });
  for (const row of rows) {
    const order = row.result as Order;
    if (order.expires <= Date.now() || ["cancelled", "synced"].includes(order.state)) continue;
    for (const line of order.lines)
      held.set(line.productId, (held.get(line.productId) ?? 0) + line.quantity);
  }
  return held;
}
