import {
  currentStore,
  issueStore,
  normalizeOrigin,
} from "../services/integrations/storeConnection.js";
import { launchShop } from "../services/integrations/shopLaunch.js";
import { CustomerRutError } from "../services/customers/customerRut.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { generalPrisma } from "../dbGeneral.js";
import { getPrismaForBusinessId } from "../db.js";
import { authRequired } from "../middlewares/auth.middleware.js";
import { ensureTenantRole, requireTenantAdmin } from "../middlewares/tenantRole.middleware.js";
import { currentPlanId } from "../services/billing/planAccessService.js";
import { getSubscriptionsByBusinessIdService } from "../services/subscriptionService.js";
import {
  executeOperation,
  hash,
  inputText,
  IntegrationError,
  object,
  scopes,
  type Scope,
} from "../services/integrations/operations.js";
import { GeneralSaleError, prismaErrorCode } from "../services/sales/generalSales.js";

import { shopEnabled } from "../services/integrations/shopStock.js";
import {
  catalog,
  cancel,
  confirm,
  reserve,
  ref,
  prefix,
  listOrders,
} from "../services/integrations/shop.js";
import { superAdminRequired } from "../middlewares/superAdminMiddleware.js";
import { channelTotals, stockSettings, allocate } from "../services/integrations/channels.js";
const router = Router();
const management = "/integration-keys";
const publicFields = {
  id: true,
  name: true,
  scopes: true,
  lastUsedAt: true,
  createdAt: true,
  revokedAt: true,
} as const;

function handle(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    try {
      await handler(req, res, next);
    } catch (error) {
      if (error instanceof GeneralSaleError) {
        if (error.statusCode === 429) res.set("Retry-After", "60");
        res.status(error.statusCode).json({ code: error.code, message: error.message });
      } else if (error instanceof CustomerRutError) {
        res.status(error.statusCode).json({
          code: error.code,
          message: error.message,
          customerIds: error.customers.map((customer) => customer.customerId),
        });
      } else if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "DAY_CLOSED" ||
          error.code === "BLOQUEO_CIERRE_PENDIENTE" ||
          error.code === "INSUFFICIENT_STOCK")
      ) {
        res.status(409).json({
          code: error.code,
          message: error.message,
          fechaPendiente: "fechaPendiente" in error ? error.fechaPendiente : null,
        });
      } else {
        console.error("Integration request failed", prismaErrorCode(error));
        res.status(503).json({
          code: "INTEGRATION_UNAVAILABLE",
          message: "No se pudo completar la operación. Reintenta con la misma referencia.",
        });
      }
    }
  };
}

const admin = [authRequired, ensureTenantRole, requireTenantAdmin];
router.get(
  management,
  ...admin,
  handle(async (req, res) => {
    const keys = await generalPrisma.integrationKey.findMany({
      where: { businessId: req.tenantBusinessId!, storeOrigin: null },
      select: publicFields,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    res.json({ keys });
  }),
);

router.post(
  management,
  ...admin,
  handle(async (req, res) => {
    const data = object(req.body);
    const name = inputText(data.name, 80);
    const selected = Array.isArray(data.scopes)
      ? scopes.filter((scope) => (data.scopes as unknown[]).includes(scope))
      : [];
    if (
      (selected.includes("store:sync") && (!shopEnabled() || selected.length !== 1)) ||
      !Array.isArray(data.scopes) ||
      !selected.length ||
      selected.length !== data.scopes.length
    ) {
      throw new IntegrationError(400, "INVALID_SCOPES", "Selecciona los permisos de la llave.");
    }
    if (selected.includes("store:sync")) {
      const { store, secret } = await issueStore(
        req.tenantBusinessId!,
        req.user!.payload!.id!,
        name,
        normalizeOrigin(data.storeOrigin),
      );
      res.status(201).json({ key: store, secret });
      return;
    }
    const id = randomUUID();
    const secret = `afk_${id}.${randomBytes(32).toString("base64url")}`;
    const key = await generalPrisma.integrationKey.create({
      data: {
        id,
        name,
        scopes: [...selected],
        digest: hash(secret),
        businessId: req.tenantBusinessId!,
        createdBy: req.user!.payload!.id!,
      },
      select: publicFields,
    });
    res.status(201).json({ key, secret });
  }),
);

router.delete(
  `${management}/:id`,
  ...admin,
  handle(async (req, res) => {
    const businessId = req.tenantBusinessId!;
    const storeKey = shopEnabled() ? await currentStore(businessId) : null;
    const { count } = await generalPrisma.integrationKey.updateMany({
      where: {
        id: inputText(req.params.id, 40),
        businessId: req.tenantBusinessId!,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    if (!count) throw new IntegrationError(404, "KEY_NOT_FOUND", "La llave activa no existe.");
    if (storeKey && storeKey.id === req.params.id) {
      try {
        const db = await getPrismaForBusinessId(businessId);
        if (!(await currentStore(businessId)))
          await db.productStock.updateMany({
            where: { webAllocation: { not: null } },
            data: { webAllocation: null, version: { increment: 1 } },
          });
      } catch {
        throw new IntegrationError(
          503,
          "STOCK_RELEASE_PENDING",
          "Token revocado. Revisa la asignación del inventario antes de volver a conectar.",
        );
      }
    }
    res.status(204).end();
  }),
);

function invalidKey(): never {
  throw new IntegrationError(401, "INVALID_API_KEY", "La llave no es válida o fue revocada.");
}

async function authorize(authorization: string | undefined, scope: Scope) {
  const match = /^Bearer (afk_([a-f0-9-]{36})\.[A-Za-z0-9_-]{43})$/i.exec(authorization ?? "");
  if (!match) invalidKey();
  const key = await generalPrisma.integrationKey.findUnique({
    where: { id: match[2] },
    include: {
      business: {
        select: {
          businessType: true,
          businessStatus: true,
          businessTimezone: true,
          businessAllowCreditSales: true,
          businessDeliveryControlEnabled: true,
        },
      },
    },
  });
  if (
    !key ||
    key.revokedAt ||
    !timingSafeEqual(Buffer.from(key.digest, "hex"), Buffer.from(hash(match[1]), "hex"))
  )
    invalidKey();
  if (!key.scopes.includes(scope)) {
    throw new IntegrationError(
      403,
      "SCOPE_REQUIRED",
      "La llave no tiene permiso para esta operación.",
    );
  }
  const now = new Date();
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const count = await generalPrisma.$executeRaw`
    UPDATE "IntegrationKey" SET "lastUsedAt" = ${now}, "windowStart" = ${minute},
      "windowCount" = CASE WHEN "windowStart" = ${minute} THEN "windowCount" + 1 ELSE 1 END
    WHERE "id" = ${key.id} AND "revokedAt" IS NULL
      AND ("windowStart" IS DISTINCT FROM ${minute} OR "windowCount" < 120)
  `;
  if (!count)
    throw new IntegrationError(
      429,
      "RATE_LIMITED",
      "Se alcanzó el límite de solicitudes de la llave.",
    );
  const membership = await generalPrisma.userBusiness.findUnique({
    where: {
      userBusinessUserId_userBusinessBusinessId: {
        userBusinessUserId: key.createdBy,
        userBusinessBusinessId: key.businessId,
      },
    },
    select: { userBusinessRole: true },
  });
  if (membership?.userBusinessRole !== "ADMIN") invalidKey();
  if (
    key.business.businessStatus !== "ACTIVE" ||
    !currentPlanId(await getSubscriptionsByBusinessIdService(key.businessId))
  ) {
    throw new IntegrationError(403, "BUSINESS_NOT_ACTIVE", "El negocio requiere acceso vigente.");
  }
  return key;
}

for (const kind of ["customers", "sales", "payments"] as const) {
  router.post(
    `/integrations/v1/${kind}`,
    handle(async (req, res) => {
      const key = await authorize(req.headers.authorization, `${kind}:write`);
      const prisma = await getPrismaForBusinessId(key.businessId);
      if (!prisma)
        throw new IntegrationError(503, "BUSINESS_UNAVAILABLE", "El negocio no está disponible.");
      const { result, created } = await executeOperation(
        {
          prisma,
          keyId: key.id,
          businessId: key.businessId,
          userId: key.createdBy,
          timezone: key.business.businessTimezone,
          businessType: key.business.businessType,
          allowCredit: key.business.businessAllowCreditSales,
          controlDelivery: key.business.businessDeliveryControlEnabled,
        },
        kind,
        req.body,
        key.scopes.includes("payments:write"),
      );
      res.status(created ? 201 : 200).json({ data: result, replayed: !created });
    }),
  );
}

const store = "/integrations/v1/store";
const pilot: RequestHandler = (_req, res, next) => {
  if (!shopEnabled()) {
    res.status(404).json({ code: "PILOT_DISABLED" });
    return;
  }
  next();
};
router.get(
  "/store-connection/channels",
  authRequired,
  ensureTenantRole,
  handle(async (req, res) => {
    const id = req.tenantBusinessId!;
    if (!(await currentStore(id))?.storeVerifiedAt) {
      res.json({ enabled: false });
      return;
    }
    const business = await generalPrisma.business.findUniqueOrThrow({
      where: { businessId: id },
      select: { businessTimezone: true },
    });
    res.json({
      enabled: true,
      ...(req.query.totals === "1"
        ? await channelTotals(await getPrismaForBusinessId(id), business.businessTimezone)
        : {}),
    });
  }),
);
for (const method of ["get", "put"] as const)
  router[method](
    "/store-connection/stock",
    pilot,
    ...admin,
    handle(async (req, res) => {
      const id = req.tenantBusinessId!;
      if (!(await currentStore(id))?.storeVerifiedAt)
        throw new IntegrationError(409, "STORE_NOT_LINKED", "Primero conecta la tienda.");
      const db = await getPrismaForBusinessId(id);
      const items =
        method === "put" ? await allocate(db, id, object(req.body)) : await stockSettings(db, id);
      const closures = await db.integrationOperation.findMany({
        where: { kind: "shop:closure" },
        orderBy: { externalId: "desc" },
        take: 30,
        select: { result: true },
      });
      res.json({ items, closures: closures.map((r: { result: unknown }) => r.result) });
    }),
  );
router.get(
  "/store-connection",
  pilot,
  ...admin,
  handle(async (req, res) => {
    res.json({ store: await currentStore(req.tenantBusinessId!), checkedAt: new Date() });
  }),
);
router.post(
  store + "/connect",
  pilot,
  handle(async (req, res) => {
    const key = await authorize(req.headers.authorization, "store:sync");
    if (
      !key.storeOrigin ||
      key.scopes.length !== 1 ||
      normalizeOrigin(object(req.body).origin) !== key.storeOrigin
    )
      throw new IntegrationError(
        403,
        "STORE_ORIGIN_MISMATCH",
        "La dirección no corresponde a la tienda vinculada.",
      );
    const prisma = await getPrismaForBusinessId(key.businessId);
    if (!prisma) throw new IntegrationError(503, "BUSINESS_UNAVAILABLE", "Negocio no disponible.");
    await prisma.product.count({ where: { productStatus: "ACTIVE" } });
    const verifiedAt = new Date();
    const updated = await generalPrisma.integrationKey.updateMany({
      where: { id: key.id, businessId: key.businessId, revokedAt: null },
      data: { storeVerifiedAt: verifiedAt },
    });
    if (!updated.count) invalidKey();
    res.json({ connected: true, verifiedAt });
  }),
);
async function storeContext(authorization?: string) {
  const key = await authorize(authorization, "store:sync");
  if (
    (!key.storeOrigin &&
      (key.id !== process.env.SHOP_KEY_ID || key.businessId !== process.env.SHOP_BUSINESS_ID)) ||
    (key.storeOrigin && !key.storeVerifiedAt) ||
    key.scopes.length !== 1
  )
    invalidKey();
  const prisma = await getPrismaForBusinessId(key.businessId);
  if (!prisma) throw new IntegrationError(503, "BUSINESS_UNAVAILABLE", "Negocio no disponible.");
  return {
    prisma,
    keyId: key.id,
    businessId: key.businessId,
    storeId: key.storeOrigin
      ? hash(key.businessId + "|" + key.storeOrigin).slice(0, 24)
      : undefined,
    userId: key.createdBy,
    timezone: key.business.businessTimezone,
    businessType: key.business.businessType,
    allowCredit: false,
    controlDelivery: key.business.businessDeliveryControlEnabled,
  };
}
router.get(
  store + "/catalog",
  pilot,
  handle(async (req, res) => {
    const ctx = await storeContext(req.headers.authorization);
    res.json({
      data: (await catalog(ctx.prisma, ctx.businessId)).map(
        ({ sku, name, available, unitPrice }) => ({
          sku,
          name,
          available,
          unitPrice,
        }),
      ),
    });
  }),
);
router.post(
  store + "/customers",
  pilot,
  handle(async (req, res) => {
    const ctx = await storeContext(req.headers.authorization);
    const { externalId, firstName, lastName, email, phone, documentNumber, documentType } = object(
      req.body,
    );
    const result = await executeOperation(
      ctx,
      "customers",
      {
        externalId: prefix(ctx.storeId) + ref(externalId),
        firstName,
        lastName,
        email,
        phone,
        documentNumber,
        documentType,
      },
      false,
    );
    res.status(result.created ? 201 : 200).json({ linked: true });
  }),
);
router.post(
  store + "/orders",
  pilot,
  handle(async (req, res) => {
    const order = await reserve(await storeContext(req.headers.authorization), object(req.body));
    res.json({
      reference: order.reference,
      total: order.total,
      expires: order.expires,
      state: order.state,
    });
  }),
);
router.post(
  store + "/orders/:id/cancel",
  pilot,
  handle(async (req, res) => {
    const ctx = await storeContext(req.headers.authorization);
    const order = await cancel(ctx, prefix(ctx.storeId) + ref(req.params.id));
    res.json({ state: order.state });
  }),
);
router.post(
  store + "/orders/:id/confirm",
  pilot,
  handle(async (req, res) => {
    const ctx = await storeContext(req.headers.authorization);
    const result = await confirm(
      ctx,
      prefix(ctx.storeId) + ref(req.params.id),
      inputText(object(req.body).paymentId, 20),
    );
    res.status(result.replayed ? 200 : 201).json(result);
  }),
);
router.post(
  store + "/retry",
  pilot,
  handle(async (req, res) => {
    const ctx = await storeContext(req.headers.authorization);
    const pending = (await listOrders(ctx.prisma, ctx.storeId))
      .filter((o) => o.state === "queued" && o.payment && o.retryAt && o.retryAt <= Date.now())
      .slice(0, 10);
    const results = await Promise.allSettled(
      pending.map((o) => confirm(ctx, o.reference, o.payment!)),
    );
    res.json({
      attempted: pending.length,
      failed: results.filter((r) => r.status === "rejected").length,
    });
  }),
);
router.get(
  "/admin/shop",
  pilot,
  authRequired,
  superAdminRequired,
  handle(async (_req, res) => {
    const prisma = await getPrismaForBusinessId(inputText(process.env.SHOP_BUSINESS_ID, 100));
    if (!prisma) throw new IntegrationError(503, "BUSINESS_UNAVAILABLE", "Negocio no disponible.");
    const businessId = inputText(process.env.SHOP_BUSINESS_ID, 100);
    const linked = await currentStore(businessId);
    res.json({
      orders: (
        await listOrders(
          prisma,
          linked?.storeOrigin
            ? hash(businessId + "|" + linked.storeOrigin).slice(0, 24)
            : undefined,
        )
      ).map(({ reference, state, attempts, error, expires, payment, saleId }) => ({
        reference,
        state,
        attempts,
        error,
        expires,
        canRetry: !!payment && state === "review",
        saleId,
      })),
    });
  }),
);
router.post(
  "/admin/shop/:id/retry",
  pilot,
  authRequired,
  superAdminRequired,
  handle(async (req, res) => {
    const ctx = await storeContext("Bearer " + process.env.SHOP_RETRY_SECRET);
    const reference = prefix(ctx.storeId) + ref(req.params.id);
    const order = (await listOrders(ctx.prisma, ctx.storeId)).find(
      (o) => o.reference === reference,
    );
    if (!order?.payment || order.state !== "review")
      throw new IntegrationError(409, "NOT_RETRYABLE", "Revisa el pago en la tienda.");
    res.json(await confirm(ctx, reference, order.payment));
  }),
);

router.post(
  "/admin/shop/launch",
  pilot,
  authRequired,
  superAdminRequired,
  handle(async (_req, res) => {
    res.status(201).json(await launchShop());
  }),
);
export default router;
