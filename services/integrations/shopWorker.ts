import { runWebClosures } from "./webClosingJob.js";
import { shopConnector } from "./shopConnector.js";
import { shopEnabled } from "./shopStock.js";

// Local process only. A restart recovers due jobs from the tenant's journal.
export function startShopWorker(port: number) {
  const secret = process.env.SHOP_RETRY_SECRET;
  if (!shopEnabled()) return;
  const completed = new Map<string, string>();
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    try {
      await runWebClosures(new Date(), completed);
    } catch {
      console.error("[tienda] No se pudieron consultar las tiendas.");
    } finally {
      closing = false;
    }
  }
  void close();
  const closureTimer = setInterval(close, 60000);
  closureTimer.unref();
  if (!secret) return closureTimer;
  const client = shopConnector("http://127.0.0.1:" + port, secret);
  let running = false;
  async function poll() {
    if (running) return;
    running = true;
    try {
      const { retries } = await client.reconcile([], async () => {});
      if (retries.failed) console.warn("[tienda] Reintentos fallidos", retries.failed);
    } catch {
      console.error("[tienda] No se pudo consultar la cola local.");
    } finally {
      running = false;
    }
  }
  const timer = setInterval(poll, 60000);
  timer.unref();
  return timer;
}
