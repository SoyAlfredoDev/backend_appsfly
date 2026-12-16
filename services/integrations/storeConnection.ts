import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "../../src/generated/general/index.js";
import { generalPrisma } from "../../dbGeneral.js";
import { hash, inputText, IntegrationError } from "./operations.js";
import { prismaErrorCode } from "../sales/generalSales.js";

const db: PrismaClient = generalPrisma;
export function normalizeOrigin(value: unknown) {
  const text = inputText(value, 240);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalidOrigin();
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    )
  )
    throw invalidOrigin();
  return url.origin;
}
function invalidOrigin() {
  return new IntegrationError(
    400,
    "INVALID_STORE_URL",
    "Usa la dirección HTTPS de la tienda sin rutas, parámetros ni credenciales.",
  );
}
const select = {
  id: true,
  name: true,
  storeOrigin: true,
  storeVerifiedAt: true,
  createdAt: true,
} as const;
export async function currentStore(businessId: string) {
  return db.integrationKey.findFirst({
    where: { businessId, storeOrigin: { not: null }, revokedAt: null },
    select,
  });
}
export async function issueStore(
  businessId: string,
  createdBy: string,
  name: string,
  storeOrigin: string,
) {
  const id = randomUUID();
  const secret = "afk_" + id + "." + randomBytes(32).toString("base64url");
  try {
    const store = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "businessId" FROM "Business" WHERE "businessId" = ${businessId} FOR UPDATE`;
      if (
        await tx.integrationKey.findFirst({
          where: { businessId, revokedAt: null, scopes: { has: "store:sync" } },
        })
      )
        throw conflict();
      return tx.integrationKey.create({
        data: {
          id,
          businessId,
          createdBy,
          name,
          storeOrigin,
          digest: hash(secret),
          scopes: ["store:sync"],
        },
        select,
      });
    });
    return { store, secret };
  } catch (error) {
    if (prismaErrorCode(error) === "P2002") throw conflict();
    throw error;
  }
}
function conflict() {
  return new IntegrationError(
    409,
    "STORE_ALREADY_LINKED",
    "Ya existe un token de tienda. Revócalo antes de generar otro.",
  );
}
