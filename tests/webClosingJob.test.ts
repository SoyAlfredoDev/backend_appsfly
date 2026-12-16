import { it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { webClosingCron, runWebClosures } from "../services/integrations/webClosingJob.js";

const { stores, db, close } = vi.hoisted(() => ({ stores: vi.fn(), db: vi.fn(), close: vi.fn() }));
vi.mock("../dbGeneral.js", () => ({ generalPrisma: { integrationKey: { findMany: stores } } }));
vi.mock("../db.js", () => ({ getPrismaForBusinessId: db }));
vi.mock("../services/integrations/channels.js", () => ({ closeWebDays: close }));
const app = express();
const path = "/api/cron/web-closures";
app.get(path, webClosingCron);
const send = () => request(app).get(path).set("Authorization", "Bearer ficticio");
const store = (id: string) => ({
  businessId: id,
  id: "key" + id,
  business: { businessTimezone: "America/Santiago" },
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "ficticio");
  stores.mockResolvedValue([store("a"), store("b")]);
  db.mockImplementation(async (id) => ({ id }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it("protege la ruta sin consultar negocios", async () => {
  await request(app).get(path).expect(401);
  await request(app).get(path).set("Authorization", "Bearer incorrecto").expect(401);
  vi.stubEnv("CRON_SECRET", "");
  await send().expect(503);
  expect(stores).not.toHaveBeenCalled();
});
it("separa errores por negocio, informa el fallo y permite reintentar", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  close.mockRejectedValueOnce(new Error("offline"));
  await send().expect(503, { code: "WEB_CLOSURES_PENDING", processed: 1, failed: 1 });
  expect(close).toHaveBeenCalledWith({ id: "b" }, "America/Santiago", "keyb", expect.any(Date));
  await send().expect(200, { processed: 2, failed: 0 });
  stores.mockRejectedValueOnce(new Error());
  await send().expect(503, { code: "WEB_CLOSURE_UNAVAILABLE" });
  stores.mockResolvedValueOnce([]);
  await send().expect(200, { processed: 0, failed: 0 });
});
it.each([
  ["2026-12-10", "03"],
  ["2026-06-10", "04"],
])("reconoce medianoche de Santiago en %s", async (date, hour) => {
  const midnight = new Date(date + "T" + hour + ":00:00Z");
  const days = new Map<string, string>();
  await runWebClosures(new Date(+midnight - 1), days);
  expect(days.get("a")).toBe(date.slice(0, 8) + "09");
  await runWebClosures(midnight, days);
  expect(days.get("a")).toBe(date);
  expect(await runWebClosures(new Date(+midnight + 1000), days)).toEqual({
    processed: 0,
    failed: 0,
  });
});
it("programa ambas ventanas en UTC", () => {
  const config = JSON.parse(readFileSync("vercel.json", "utf8"));
  expect(config.crons).toEqual(
    expect.arrayContaining([
      { path, schedule: "0 3 * * *" },
      { path: path + "/reconcile", schedule: "0 4 * * *" },
    ]),
  );
});
