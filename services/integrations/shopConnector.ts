// Import exclusively on the store server. The buyer never receives this secret.
type Basket = { orderId: string; customerId: string; lines: { sku: string; quantity: number }[] };
type Buyer = {
  externalId: string;
  firstName: string;
  lastName?: string;
  email?: string;
  phone?: string;
  documentType?: string;
  documentNumber?: string;
};
type Paid = { orderId: string; paymentId: string };
export function shopConnector(origin: string, secret: string) {
  const url = new URL(origin);
  if (
    typeof window !== "undefined" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !secret
  )
    throw new Error("Usa un servidor local de pruebas.");
  async function call<T>(path: string, body?: object): Promise<T> {
    const res = await fetch(url.origin + "/api/integrations/v1/store/" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.code || "STORE_ERROR"), { status: res.status });
    return data;
  }
  const confirm = ({ orderId, paymentId }: Paid) =>
    call<{ id: string; replayed: boolean }>("orders/" + encodeURIComponent(orderId) + "/confirm", {
      paymentId,
    });
  const connect = (origin: string) =>
    call<{ connected: true; verifiedAt: string }>("connect", { origin });
  return {
    connect,
    monitor(origin: string, onError: (error: unknown) => void) {
      let pending = false;
      const ping = async () => {
        if (pending) return;
        pending = true;
        try {
          await connect(origin);
        } catch (error) {
          onError(error);
        } finally {
          pending = false;
        }
      };
      void ping();
      const timer = setInterval(ping, 10000);
      return () => clearInterval(timer);
    },
    catalog: () =>
      call<{ data: { sku: string; name: string; available: number; unitPrice: number }[] }>(
        "catalog",
      ),
    customer: (buyer: Buyer) => call<{ linked: true }>("customers", buyer),
    reserve: (basket: Basket) =>
      call<{ reference: string; expires: number; total: number; state: string }>("orders", basket),
    cancel: (id: string) =>
      call<{ state: string }>("orders/" + encodeURIComponent(id) + "/cancel", {}),
    confirm,
    // The caller reads its durable paid-but-unacknowledged queue and saves the receipt.
    async reconcile(paid: Paid[], ack: (order: Paid, saleId: string) => Promise<void>) {
      const failed: string[] = [];
      for (const order of paid) {
        try {
          const result = await confirm(order);
          await ack(order, result.id);
        } catch {
          failed.push(order.orderId);
        }
      }
      const retries = await call<{ attempted: number; failed: number }>("retry", {});
      return { failed, retries };
    },
  };
}
