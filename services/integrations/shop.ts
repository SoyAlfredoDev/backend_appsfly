import { randomUUID } from "node:crypto";
import type { Prisma } from "../../src/generated/business/index.js";
import { businessInstantDateKey } from "../../libs/businessTimezone.js";
import { serializable, GeneralSaleError } from "../sales/generalSales.js";
import {
  executeOperation,
  hash,
  inputText,
  object,
  IntegrationError,
  type Context,
} from "./operations.js";
import { reservations, orderKind, ttl, type Order } from "./shopStock.js";

type Tx = Prisma.TransactionClient;
function fail(code: string, status = 409): never {
  throw new IntegrationError(status, code, "Revisa la operación de tienda y su referencia.");
}
export function ref(value: unknown) {
  const id = inputText(value, 55);
  if (!/^[\w-]+$/.test(id)) fail("INVALID_STORE_ID", 400);
  return id;
}
export function prefix(storeId?: string) {
  const name = ref(storeId ?? process.env.SHOP_ID);
  if (name.length > 30) fail("INVALID_STORE_ID");
  return "web:" + name + ":";
}
export async function catalog(tx: Tx, businessId: string) {
  const allowed = (setting("SHOP_SKUS", businessId) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const held = await reservations(tx);
  const rows = await tx.product.findMany({
    where: {
      productSKU: { in: allowed },
      isVariantParent: false,
      productStatus: "ACTIVE",
      productRequiresLabWork: false,
      productPrice: { gt: 0 },
    },
    select: {
      productId: true,
      productSKU: true,
      productName: true,
      productPrice: true,
      productStock: { select: { quantityOnHand: true, webAllocation: true, version: true } },
    },
  });
  return rows.map((p) => ({
    productId: p.productId,
    sku: p.productSKU,
    name: p.productName,
    unitPrice: p.productPrice,
    version: p.productStock?.version,
    available: Math.max(
      0,
      (p.productStock?.webAllocation ?? p.productStock?.quantityOnHand ?? 0) -
        (held.get(p.productId) ?? 0),
    ),
  }));
}
async function read(tx: Tx, reference: string) {
  const row = await tx.integrationOperation.findFirst({
    where: { kind: orderKind, externalId: reference },
  });
  if (!row) fail("ORDER_NOT_FOUND", 404);
  return { id: row.id, order: row.result as Order };
}
async function write(tx: Tx, id: string, order: Order) {
  await tx.integrationOperation.update({ where: { id }, data: { result: order } });
}
export async function reserve(ctx: Context, data: Record<string, unknown>) {
  const reference = prefix(ctx.storeId) + ref(data.orderId);
  const customer = prefix(ctx.storeId) + ref(data.customerId);
  if (!Array.isArray(data.lines) || !data.lines.length || data.lines.length > 50)
    fail("INVALID_LINES", 400);
  const requested = data.lines
    .map((raw) => {
      const line = object(raw);
      const sku = inputText(line.sku, 100);
      const quantity = line.quantity;
      if (
        typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        quantity > 9999
      )
        fail("INVALID_QUANTITY", 400);
      return { sku, quantity };
    })
    .sort((a, b) => a.sku.localeCompare(b.sku));
  if (new Set(requested.map((l) => l.sku)).size !== requested.length) fail("DUPLICATE_SKU", 400);
  const digest = hash(JSON.stringify({ customer, requested }));
  return serializable(ctx.prisma, async (tx) => {
    const old = await tx.integrationOperation.findFirst({
      where: { kind: orderKind, externalId: reference },
    });
    if (old) {
      if (old.digest !== digest) fail("EXTERNAL_REFERENCE_CONFLICT");
      const previous = old.result as Order;
      if (previous.state === "reserved" && previous.expires <= Date.now())
        fail("RESERVATION_EXPIRED");
      return previous;
    }
    if (
      !(await tx.integrationOperation.findFirst({
        where: { kind: "customers", externalId: customer },
      }))
    )
      fail("CUSTOMER_NOT_LINKED");
    const products = await catalog(tx, ctx.businessId);
    const lines = [];
    for (const item of requested) {
      const p = products.find((row) => row.sku === item.sku);
      if (!p) fail("SKU_NOT_MAPPED");
      if (p.available < item.quantity || p.version === undefined) fail("INSUFFICIENT_STOCK");
      await tx.productStock.update({
        where: { productId: p.productId, version: p.version },
        data: { version: { increment: 1 } },
      });
      lines.push({ ...item, unitPrice: p.unitPrice, productId: p.productId });
    }
    const total = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
    if (total > 2147483647) fail("INVALID_TOTAL");
    const order: Order = {
      reference,
      customer,
      lines,
      total,
      expires: Date.now() + ttl,
      state: "reserved",
      attempts: 0,
    };
    await tx.integrationOperation.create({
      data: {
        id: randomUUID(),
        kind: orderKind,
        externalId: reference,
        digest,
        result: order,
        keyId: ctx.keyId,
      },
    });
    return order;
  });
}
export async function cancel(ctx: Context, reference: string) {
  return serializable(ctx.prisma, async (tx) => {
    const { id, order } = await read(tx, reference);
    if (order.state === "cancelled") return order;
    if (order.state !== "reserved") fail("REVIEW_REFUND");
    order.state = "cancelled";
    await write(tx, id, order);
    return order;
  });
}
function setting(name: string, businessId: string) {
  return (
    process.env[name + "_" + hash(businessId).slice(0, 16)] ??
    (businessId === process.env.SHOP_BUSINESS_ID ? process.env[name] : undefined)
  );
}
async function verify(order: Order, timezone: string, businessId: string) {
  const collector = setting("SHOP_COLLECTOR", businessId);
  const token = setting("SHOP_MP_TEST_TOKEN", businessId);
  if (!token?.startsWith("TEST-") || !collector) fail("SANDBOX_NOT_CONFIGURED", 503);
  const res = await fetch("https://api.mercadopago.com/v1/payments/" + order.payment, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  if (!res.ok) fail("PROVIDER_UNAVAILABLE", 503);
  const p = object(await res.json());
  if (
    p.live_mode !== false ||
    String(p.id) !== order.payment ||
    String(p.collector_id) !== collector ||
    p.external_reference !== order.reference ||
    p.currency_id !== "CLP" ||
    p.transaction_amount !== order.total ||
    p.transaction_amount_refunded !== 0
  )
    fail("PAYMENT_MISMATCH");
  if (["pending", "in_process"].includes(String(p.status))) fail("PAYMENT_PENDING", 503);
  if (p.status !== "approved") fail("PAYMENT_NOT_APPROVED");
  const method =
    p.payment_type_id === "debit_card"
      ? "debit"
      : p.payment_type_id === "credit_card"
        ? "credit_card"
        : p.payment_type_id === "bank_transfer"
          ? "transfer"
          : null;
  if (!method) fail("UNSUPPORTED_METHOD");
  const date = new Date(inputText(p.date_approved, 60));
  if (!Number.isFinite(date.valueOf()) || date.valueOf() > Date.now() + 60000)
    fail("INVALID_PAYMENT_DATE");
  return { method, occurredOn: businessInstantDateKey(date, timezone) };
}
export async function confirm(ctx: Context, reference: string, payment: string) {
  if (!/^\d{1,20}$/.test(payment)) fail("INVALID_PAYMENT_ID", 400);
  const order = await serializable(ctx.prisma, async (tx) => {
    const { id, order } = await read(tx, reference);
    if (order.payment && order.payment !== payment) fail("PAYMENT_REFERENCE_CONFLICT");
    if (order.state === "synced") return order;
    if (order.state === "cancelled") {
      order.error = "REVIEW_REFUND";
      order.payment = payment;
      await write(tx, id, order);
      return order;
    }
    order.payment = payment;
    order.state = "queued";
    order.attempts++;
    order.retryAt = Date.now() + 60000;
    await write(tx, id, order);
    return order;
  });
  if (order.state === "cancelled") fail("REVIEW_REFUND");
  if (order.state === "synced") return { id: order.saleId, replayed: true };
  try {
    const { method, occurredOn } = await verify(order, ctx.timezone, ctx.businessId);
    const result = await executeOperation(
      ctx,
      "sales",
      {
        externalId: reference,
        occurredOn,
        customerExternalId: order.customer,
        comment: "Online " + reference,
        lines: order.lines.map(({ sku, quantity, unitPrice }) => ({ sku, quantity, unitPrice })),
        payments: [{ externalId: "mp:" + payment, amount: order.total, method, confirmed: true }],
      },
      true,
      {
        before: async (tx) => {
          const current = await read(tx, reference);
          if (current.order.state === "cancelled" || current.order.payment !== payment)
            fail("ORDER_CHANGED");
          if (current.order.expires <= Date.now()) fail("RESERVATION_EXPIRED");
          const products = await catalog(tx, ctx.businessId);
          for (const line of order.lines) {
            if (
              !products.some(
                (p) =>
                  p.productId === line.productId &&
                  p.sku === line.sku &&
                  p.unitPrice === line.unitPrice,
              )
            )
              fail("CATALOG_CHANGED");
          }
          // Release only inside the transaction which consumes these units.
          await write(tx, current.id, { ...current.order, state: "synced" });
        },
        after: async (tx, saleId) => {
          const current = await read(tx, reference);
          delete current.order.error;
          delete current.order.retryAt;
          await write(tx, current.id, { ...current.order, saleId });
        },
      },
    );
    return { id: object(result.result).id, replayed: !result.created };
  } catch (error) {
    const failure =
      error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : "PROVIDER_UNAVAILABLE";
    const retry =
      order.attempts < 5 &&
      ["PROVIDER_UNAVAILABLE", "PAYMENT_PENDING", "SALE_WRITE_CONFLICT"].includes(failure);
    await serializable(ctx.prisma, async (tx) => {
      const current = await read(tx, reference);
      if (current.order.state === "synced" || current.order.attempts !== order.attempts) return;
      order.error = failure;
      order.state = retry ? "queued" : "review";
      if (retry) order.retryAt = Date.now() + 30000 * 2 ** order.attempts;
      else delete order.retryAt;
      if (["PAYMENT_NOT_APPROVED", "PAYMENT_MISMATCH"].includes(failure)) delete order.payment;
      await write(tx, current.id, order);
    });
    if (error instanceof GeneralSaleError || failure !== "PROVIDER_UNAVAILABLE") throw error;
    fail(failure, 503);
  }
}
export async function listOrders(tx: Tx, storeId?: string) {
  const rows = await tx.integrationOperation.findMany({
    where: { kind: orderKind, externalId: { startsWith: prefix(storeId) } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => r.result as Order);
}
