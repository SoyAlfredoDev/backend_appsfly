import type { RequestHandler } from "express";
import { timingSafeEqual } from "node:crypto";
import { generalPrisma } from "../../dbGeneral.js";
import { getPrismaForBusinessId } from "../../db.js";
import { businessInstantDateKey } from "../../libs/businessTimezone.js";
import { closeWebDays } from "./channels.js";

export async function runWebClosures(now = new Date(), completed?: Map<string, string>) {
  const stores = await generalPrisma.integrationKey.findMany({
    where: { storeVerifiedAt: { not: null }, storeOrigin: { not: null } },
    orderBy: { createdAt: "desc" },
    distinct: ["businessId"],
    select: { id: true, businessId: true, business: { select: { businessTimezone: true } } },
  });
  let processed = 0,
    failed = 0;
  for (const store of stores) {
    const tz = store.business.businessTimezone;
    try {
      const day = businessInstantDateKey(now, tz);
      if (!day) throw new Error("Invalid date");
      if (completed?.get(store.businessId) === day) continue;
      const db = await getPrismaForBusinessId(store.businessId);
      if (!db) throw new Error("Missing tenant");
      await closeWebDays(db, tz, store.id, now);
      completed?.set(store.businessId, day);
      processed++;
    } catch {
      failed++;
      console.error("[tienda] Cierre web pendiente", store.businessId);
    }
  }
  return { processed, failed };
}
export const webClosingCron: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    res.status(503).json({ code: "CRON_NOT_CONFIGURED" });
    return;
  }
  const supplied = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from("Bearer " + secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    res.status(401).json({ code: "UNAUTHORIZED" });
    return;
  }
  try {
    const result = await runWebClosures();
    if (result.failed) {
      res.status(503).json({ code: "WEB_CLOSURES_PENDING", ...result });
      return;
    }
    res.json(result);
  } catch {
    console.error("[tienda] No se pudieron consultar las tiendas.");
    res.status(503).json({ code: "WEB_CLOSURE_UNAVAILABLE" });
  }
};
