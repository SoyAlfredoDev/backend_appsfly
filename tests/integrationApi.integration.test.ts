import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { vi, afterEach, afterAll, describe, expect, it } from "vitest";

const enabled =
  process.env.TEST_INTEGRATION_DB === "true" &&
  [
    process.env.DATABASE_GENERAL_URL,
    process.env.DATABASE_SHARED_URL,
    process.env.DATABASE_URL,
  ].every(
    (value) =>
      value &&
      new URL(value).hostname === "127.0.0.1" &&
      (new URL(value).pathname.startsWith("/af_integration_") ||
        ["/appsfly_isolation", "/appsfly_dedicated_qa", "/appsfly_trial_qa"].includes(
          new URL(value).pathname,
        )),
  );

describe.skipIf(!enabled)("API externa con PostgreSQL local", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    const { disconnectTenantClients } = await import("../db.js");
    const { disconnectSharedTenantClient } =
      await import("../services/database/sharedTenantClient.js");
    const { generalPrisma } = await import("../dbGeneral.js");
    await Promise.all([
      disconnectTenantClients(),
      disconnectSharedTenantClient(),
      generalPrisma.$disconnect(),
    ]);
  });

  it.each([
    ["DEDICATED", "general"],
    ["SHARED", "general"],
    ["SHARED", "optics"],
    ["SHARED", "clothing_store"],
    ["SHARED", "hardware_store"],
  ] as const)(
    "registra y concilia reintentos HTTP en %s para %s",
    async (mode, businessType) => {
      const { default: app } = await import("../app.js");
      const { generalPrisma: general } = await import("../dbGeneral.js");
      const { getPrismaForBusinessId } = await import("../db.js");
      const { getTodayBusinessDate } = await import("../libs/businessTimezone.js");
      const businessId = `qa-${randomUUID()}`;
      const userId = randomUUID();
      const userEmail = `${userId}@example.invalid`;
      const planId = `qa-${randomUUID()}`;
      await general.user.create({
        data: {
          userId,
          userEmail,
          userFirstName: "QA",
          userLastName: "API",
          userPassword: "qa",
          userPhoneNumber: "000000000",
          userCodePhoneNumber: "+56",
          userDocumentType: "RUT",
          userDocumentNumber: userId,
        },
      });
      await general.business.create({
        data: {
          businessId,
          businessName: "QA API " + mode,
          businessType,
          businessDocumentType: "RUT",
          businessDocumentNumber: businessId,
          businessEmail: userEmail,
          businessPhoneNumber: "000000000",
          businessCodePhoneNumber: "+56",
          businessCountry: "CL",
          businessEntity: "COMPANY",
          businessStatus: "ACTIVE",
          businessDatabaseStatus: "ACTIVE",
          businessDatabaseMode: mode,
          businessAllowCreditSales: true,
          businessConnectionDB: mode === "DEDICATED" ? process.env.DATABASE_URL : null,
        },
      });
      await general.userBusiness.create({
        data: {
          userBusinessUserId: userId,
          userBusinessBusinessId: businessId,
          userBusinessRole: "ADMIN",
        },
      });
      await general.plan.create({
        data: { planId, planName: "QA", planPrice: 0, planDuration: 1, planFeatures: {} },
      });
      if (mode === "SHARED" && businessType === "general") {
        vi.stubEnv("SHOP_PILOT", "sandbox");
        vi.stubEnv("SHOP_BUSINESS_ID", businessId);
        const { launchShop } = await import("../services/integrations/shopLaunch.js");
        await general.plan.upsert({
          where: { planId: "P005" },
          create: {
            planId: "P005",
            planName: "Start",
            planPrice: 0,
            planDuration: 1,
            planFeatures: {},
          },
          update: {},
        });
        const gift = await launchShop();
        expect(gift).toMatchObject({
          subscriptionPlanId: "P005",
          autoRenewEnabled: false,
          subscriptionAmount: 0,
        });
        expect(gift.subscriptionEndDate.getUTCFullYear()).toBe(
          gift.subscriptionStartDate.getUTCFullYear() + 1,
        );
        await expect(launchShop()).rejects.toMatchObject({ code: "SUBSCRIPTION_HISTORY" });
      } else
        await general.subscription.create({
          data: {
            subscriptionId: randomUUID(),
            subscriptionBusinessId: businessId,
            subscriptionPlanId: planId,
            subscriptionStartDate: new Date(),
            subscriptionEndDate: new Date(Date.now() + 86400000),
            subscriptionDuration: 1,
            subscriptionStatus: "ACTIVE",
            subscriptionAmount: 0,
            subscriptionPaymentMethod: "PROMO_FREE_TRIAL",
            subscriptionPlanFeatures: {},
            createdByUserId: userId,
          },
        });
      const tenant = await getPrismaForBusinessId(businessId);
      if (!tenant) throw new Error("Falta la base QA.");
      await tenant.user.create({
        data: { userId, userEmail, userFirstName: "QA", userLastName: "API", userRole: "ADMIN" },
      });
      const category = await tenant.category.create({
        data: { categoryName: "QA", allowedFor: "PRODUCTS", createdByUserId: userId },
      });
      const sku = `sku-${randomUUID()}`;
      const product = await tenant.product.create({
        data: {
          productName: "Cuaderno QA",
          productSKU: sku,
          categoryId: category.categoryId,
          productPrice: 5000,
          productPriceFixed: true,
          productStatus: "ACTIVE",
          productUnit: "UNIT",
          createdByUserId: userId,
        },
      });
      await tenant.productStock.create({
        data: { productId: product.productId, quantityOnHand: 10 },
      });
      const token = jwt.sign({ payload: { id: userId } }, process.env.TOKEN_SECRET!);
      const manage = (path: string, method: "post" | "get" | "delete") =>
        request(app)
          [method](`/api/integration-keys${path}`)
          .set("Authorization", `Bearer ${token}`)
          .set("X-AppsFly-Business-Id", businessId);
      const createdKey = await manage("", "post")
        .send({
          name: "QA con los tres permisos",
          scopes: ["customers:write", "sales:write", "payments:write"],
        })
        .expect(201);
      const keyId: string = createdKey.body.key.id;
      const key: string = createdKey.body.secret;
      const post = (kind: string, body: object, credential = key) =>
        request(app)
          .post(`/api/integrations/v1/${kind}`)
          .set("Authorization", `Bearer ${credential}`)
          .set("X-AppsFly-Business-Id", "id-externo-ignorado")
          .send(body);
      const source = randomUUID();
      const customer = { externalId: `${source}:cliente`, firstName: "Persona QA" };
      const newCustomer = await post("customers", customer).expect(201);
      expect((await post("customers", customer).expect(200)).body.data.id).toBe(
        newCustomer.body.data.id,
      );
      const occurredOn = getTodayBusinessDate("America/Santiago");
      if (!occurredOn) throw new Error("Fecha de prueba inválida");
      const sale = {
        externalId: `${source}:venta`,
        occurredOn,
        customerExternalId: customer.externalId,
        lines: [{ sku, quantity: 2, unitPrice: 5000 }],
        payments: [
          { externalId: `${source}:inicial`, amount: 2000, method: "transfer", confirmed: true },
        ],
      };
      const limited = await manage("", "post")
        .send({ name: "Solo ventas", scopes: ["sales:write"] })
        .expect(201);
      await post("sales", sale, limited.body.secret).expect(403);
      await post("sales", { ...sale, occurredOn: "2020-01-01" }).expect(409);
      const sales = await Promise.all([post("sales", sale), post("sales", sale)]);
      expect(sales.map(({ status }) => status).sort()).toEqual([200, 201]);
      const saved = sales[0].body.data;
      expect(sales[1].body.data.id).toBe(saved.id);
      expect(saved.balance).toBe(8000);
      await post("sales", { ...sale, comment: "Datos distintos" }).expect(409);
      await post("payments", {
        ...sale.payments[0],
        occurredOn,
        saleExternalId: sale.externalId,
      }).expect(200);

      const payment = {
        externalId: `${source}:abono`,
        saleExternalId: sale.externalId,
        occurredOn,
        amount: 3000,
        method: "transfer",
        confirmed: true,
      };
      const payments = await Promise.all([post("payments", payment), post("payments", payment)]);
      expect(payments.map(({ status }) => status).sort()).toEqual([200, 201]);
      expect(payments[0].body.data.id).toBe(payments[1].body.data.id);
      await post("payments", { ...payment, amount: 1000 }).expect(409);
      const overpaid = await post("payments", {
        ...payment,
        externalId: `${source}:exceso`,
        amount: 6000,
      }).expect(409);
      expect(overpaid.body.code).toBe("PAYMENT_EXCEEDS_BALANCE");

      expect(await tenant.sale.findUnique({ where: { saleId: saved.id } })).toMatchObject({
        saleTotal: 10000,
        saleTotalPayments: 5000,
        salePendingAmount: 5000,
      });
      expect(await tenant.sale.count({ where: { saleCustomerId: newCustomer.body.data.id } })).toBe(
        1,
      );
      expect(await tenant.payment.count({ where: { saleId: saved.id } })).toBe(2);
      expect(
        await tenant.transactions.count({
          where: { transactionRecordId: { in: [payments[0].body.data.id, saved.payments[0].id] } },
        }),
      ).toBe(2);
      expect(
        await tenant.productStock.findUnique({ where: { productId: product.productId } }),
      ).toMatchObject({ quantityOnHand: 8 });
      if (mode === "SHARED") {
        const { getSharedTenantClient } =
          await import("../services/database/sharedTenantClient.js");
        const unrelated = await getSharedTenantClient(`unrelated-${randomUUID()}`);
        expect(
          await unrelated.integrationOperation.count({ where: { externalId: sale.externalId } }),
        ).toBe(0);
      }
      const invalidStock = await post("sales", {
        ...sale,
        externalId: `${source}:sin-stock`,
        payments: [],
        lines: [{ sku, quantity: 99, unitPrice: 5000 }],
      }).expect(409);
      expect(invalidStock.body.code).toBe("INSUFFICIENT_STOCK");

      vi.stubEnv("SHOP_PILOT", "sandbox");
      const storeOrigin = "https://demo-" + source + ".example.invalid";
      const createStore = () =>
        manage("", "post").send({ name: "Tienda ficticia", storeOrigin, scopes: ["store:sync"] });
      await manage("", "post")
        .send({
          name: "URL inválida",
          storeOrigin: "https://user:pass@example.invalid",
          scopes: ["store:sync"],
        })
        .expect(400);
      const issued = await Promise.all([createStore(), createStore()]);
      expect(issued.map((r) => r.status).sort()).toEqual([201, 409]);
      const storeKey = issued.find((r) => r.status === 201)!;
      const status = (id: string) =>
        request(app)
          .get("/api/store-connection")
          .set("Authorization", "Bearer " + token)
          .set("X-AppsFly-Business-Id", id);
      await status("otro-negocio").expect(403);
      const initial = (await status(businessId).expect(200)).body;
      expect(initial.store).toMatchObject({ storeOrigin, storeVerifiedAt: null });
      expect(JSON.stringify(initial)).not.toContain(storeKey.body.secret);
      vi.stubEnv("SHOP_BUSINESS_ID", businessId);
      vi.stubEnv("SHOP_SKUS", sku);
      vi.stubEnv("SHOP_COLLECTOR", "777");
      vi.stubEnv("SHOP_MP_TEST_TOKEN", "TEST-ficticio");
      const online = (path: string, body: object = {}) =>
        post("store/" + path, body, storeKey.body.secret);
      await online("orders", {}).expect(401);
      await online("connect", { origin: "https://otra.example.invalid" }).expect(403);
      await online("connect", { origin: storeOrigin + "/" }).expect(200);
      expect((await status(businessId)).body.store.storeVerifiedAt).toBeTruthy();
      await post("store/orders", {}).expect(403);
      await post("sales", sale, storeKey.body.secret).expect(403);
      await online("customers", { externalId: "buyer", firstName: "Ejemplo" }).expect(201);
      const basket = { orderId: "A", customerId: "buyer", lines: [{ sku, quantity: 2 }] };
      const stock = async () =>
        (await tenant.productStock.findUniqueOrThrow({ where: { productId: product.productId } }))
          .quantityOnHand;
      const hold = await online("orders", basket).expect(200);
      const shop = hold.body.reference.split(":")[1];
      expect(hold.body.total).toBe(10000);
      await online("orders", basket).expect(200);
      await online("orders", { ...basket, lines: [{ sku, quantity: 3 }] }).expect(409);
      expect(await stock()).toBe(8);
      await post("sales", {
        ...sale,
        externalId: source + ":conflict",
        payments: [],
        lines: [{ sku, quantity: 7, unitPrice: 5000 }],
      }).expect(409);
      const fakePayment = (id: string, orderId: string, amount = 10000) =>
        Response.json({
          id,
          live_mode: false,
          collector_id: 777,
          external_reference: "web:" + shop + ":" + orderId,
          currency_id: "CLP",
          transaction_amount: amount,
          transaction_amount_refunded: 0,
          status: "approved",
          payment_type_id: "debit_card",
          date_approved: new Date().toISOString(),
        });
      const paymentA = String(parseInt(source.slice(0, 8), 16)) + "11";
      const mp = vi.fn(async (url: string) =>
        url.endsWith("12") ? fakePayment("12", "B") : fakePayment(paymentA, "A"),
      );
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
        url.startsWith("http://127.0.0.1:") ? realFetch(url, init) : mp(url),
      );
      const confirmA = () => online("orders/A/confirm", { paymentId: paymentA });
      mp.mockResolvedValueOnce(fakePayment(paymentA, "A", 10));
      await confirmA().expect(409);
      mp.mockResolvedValueOnce(new Response("", { status: 503 }));
      await confirmA().expect(503);
      expect(await stock()).toBe(8);
      const simultaneous = await Promise.all([confirmA(), confirmA()]);
      expect(simultaneous.map((r) => r.status).sort()).toEqual([200, 201]);
      const onlineId = simultaneous[0].body.id;
      expect(simultaneous[1].body.id).toBe(onlineId);
      expect(await tenant.sale.findUniqueOrThrow({ where: { saleId: onlineId } })).toMatchObject({
        saleChannel: "WEB",
        saleTotal: 10000,
        salePendingAmount: 0,
        saleTotalPayments: 10000,
      });
      expect(await tenant.payment.count({ where: { saleId: onlineId } })).toBe(1);
      expect(
        await tenant.inventoryMovement.count({ where: { productId: product.productId } }),
      ).toBe(2);
      expect(await stock()).toBe(6);
      const { shopConnector } = await import("../services/integrations/shopConnector.js");
      const server = app.listen(0, "127.0.0.1");
      try {
        const { once } = await import("node:events");
        if (!server.listening) await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Puerto local no disponible");
        const connector = shopConnector("http://127.0.0.1:" + address.port, storeKey.body.secret);
        expect((await connector.catalog()).data).toMatchObject([{ sku, available: 6 }]);
        const ack = vi.fn(async () => {});
        const paid = { orderId: "A", paymentId: paymentA };
        expect((await connector.reconcile([paid], ack)).failed).toEqual([]);
        expect(ack).toHaveBeenCalledWith(paid, onlineId);
      } finally {
        server.close();
      }
      await online("orders/A/cancel").expect(409);
      await online("orders", { ...basket, orderId: "B" }).expect(200);
      await online("orders", { ...basket, orderId: "C" }).expect(200);
      await online("orders/C/cancel").expect(200);
      const available = async () =>
        (
          await request(app)
            .get("/api/integrations/v1/store/catalog")
            .set("Authorization", "Bearer " + storeKey.body.secret)
            .expect(200)
        ).body.data[0].available;
      expect(await available()).toBe(4);
      const different = await Promise.all(
        ["D", "E"].map((orderId) =>
          online("orders", { ...basket, orderId, lines: [{ sku, quantity: 3 }] }),
        ),
      );
      expect(different.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await available()).toBe(1);
      const winner = different[0].status === 200 ? "D" : "E";
      await online("orders/" + winner + "/cancel").expect(200);
      expect(await available()).toBe(4);
      await online("orders", { ...basket, orderId: "F" }).expect(200);
      mp.mockResolvedValueOnce(new Response("", { status: 503 }));
      await online("orders/F/confirm", { paymentId: "13" }).expect(503);
      const future = Date.now() + 16 * 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(future);
      try {
        mp.mockResolvedValueOnce(fakePayment("13", "F"));
        expect((await online("retry").expect(200)).body).toEqual({ attempted: 1, failed: 1 });
        expect(await available()).toBe(6);
        expect(
          (
            await tenant.integrationOperation.findFirstOrThrow({
              where: { kind: "shop:order", externalId: "web:" + shop + ":F" },
            })
          ).result,
        ).toMatchObject({ state: "review", error: "RESERVATION_EXPIRED" });
      } finally {
        clock.mockRestore();
      }
      expect(await stock()).toBe(6);
      if (mode === "SHARED") {
        const { createDailyClosureForDate } =
          await import("../services/dailySalesClosureService.js");
        await post("payments", {
          ...payment,
          externalId: source + ":cash",
          amount: 1000,
          method: "cash",
        }).expect(201);
        const closureInput = {
          dailySalesDay: occurredOn,
          dailySalesId: randomUUID(),
          createdByUserId: userId,
          prisma: tenant,
          timeZone: "America/Santiago",
          countedCash: 1000,
          withoutCashCount: false,
        };
        await createDailyClosureForDate(closureInput);
        const closure = () =>
          tenant.dailySales.findFirstOrThrow({ where: { dailySalesDay: occurredOn } });
        const snapshot = await closure();
        expect(snapshot).toMatchObject({
          dailySalesTotalSales: 10000,
          dailySalesNumberOfSales: 1,
          dailySalesTotalIncome: 6000,
          dailySalesExpectedCash: 1000,
          dailySalesCashDifference: 0,
          dailySalesDetailIncome: { "0": 0, "2": 1000, "3": 5000 },
        });
        await confirmA().expect(200);
        const settings = (method: "get" | "put") =>
          request(app)
            [method]("/api/store-connection/stock")
            .set("Authorization", "Bearer " + token)
            .set("X-AppsFly-Business-Id", businessId);
        const item = (await settings("get").expect(200)).body.items[0];
        await settings("put")
          .send({ ...item, allocation: 7 })
          .expect(400);
        await settings("put")
          .send({ ...item, allocation: 4 })
          .expect(200);
        await settings("put")
          .send({ ...item, allocation: 3 })
          .expect(409);
        await online("orders/B/confirm", { paymentId: "12" }).expect(201);
        await online("orders/B/confirm", { paymentId: "12" }).expect(200);
        expect(await closure()).toEqual(snapshot);
        expect(await stock()).toBe(4);
        expect((await settings("get")).body.items[0].allocation).toBe(2);
        const { applyInventoryMovement } =
          await import("../services/inventory/inventoryService.js");
        await expect(
          tenant.$transaction(
            (tx: import("../src/generated/business/index.js").Prisma.TransactionClient) =>
              applyInventoryMovement(tx, {
                productId: product.productId,
                movementType: "VENTA",
                quantityDelta: -3,
                createdByUserId: userId,
              }),
          ),
        ).rejects.toMatchObject({ code: "INSUFFICIENT_STOCK" });
        expect(await stock()).toBe(4);
        const totals = await request(app)
          .get("/api/store-connection/channels?totals=1")
          .set("Authorization", "Bearer " + token)
          .set("X-AppsFly-Business-Id", businessId)
          .expect(200);
        expect(totals.body).toMatchObject({
          enabled: true,
          day: { web: 20000, physical: 10000 },
          month: { web: 20000, physical: 10000 },
        });
        const [year, month] = occurredOn.split("-").map(Number);
        const { getMonthlySalesReport, getYearlySalesReport } =
          await import("../services/reportsService.js");
        const { getSales } = await import("../services/salesServices.js");
        const { getItemSalesReport } = await import("../services/sales/itemSalesReport.js");
        for (const channel of ["WEB", "PHYSICAL"] as const) {
          const count = channel === "WEB" ? 2 : 1;
          const monthly = await getMonthlySalesReport(
            month,
            year,
            tenant,
            closureInput.timeZone,
            channel,
          );
          expect(monthly.rows).toHaveLength(count);
          expect(monthly.summary.totalSales).toBe(10000 * count);
          expect(
            (await getYearlySalesReport(year, tenant, closureInput.timeZone, channel)).summary
              .totalSales,
          ).toBe(10000 * count);
          const list = await getSales(tenant, { channel, page: 1, limit: 1 });
          expect(list).toMatchObject({ pagination: { total: count } });
          const report = await getItemSalesReport(tenant, {
            channel,
            itemKind: "product",
            itemId: product.productId,
            startDate: occurredOn,
            endDate: occurredOn,
            page: 1,
            timeZone: closureInput.timeZone,
          });
          expect(report?.totals).toMatchObject({
            saleCount: count,
            quantity: count * 2,
            amount: count * 10000,
          });
        }
        const { closeWebDays } = await import("../services/integrations/channels.js");
        const close = () =>
          closeWebDays(
            tenant,
            closureInput.timeZone,
            storeKey.body.key.id,
            new Date(Date.now() + 86400000),
          );
        await Promise.all([close(), close()]);
        await close();
        expect((await settings("get")).body.closures).toMatchObject([
          { day: occurredOn, count: 2, sales: 20000, income: 20000 },
        ]);
        expect(await closure()).toEqual(snapshot);
        await post("sales", sale).expect(200);
        await post("payments", payment).expect(200);
        const blocked = await post("payments", {
          ...payment,
          externalId: `${source}:cerrado`,
          amount: 1000,
        }).expect(409);
        expect(blocked.body.code).toBe("DAY_CLOSED");
      }
      if (mode === "DEDICATED") {
        const paymentB = paymentA + "2";
        mp.mockResolvedValueOnce(new Response("", { status: 503 }));
        await online("orders/B/confirm", { paymentId: paymentB }).expect(503);
        const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
        try {
          mp.mockResolvedValueOnce(fakePayment(paymentB, "B"));
          expect((await online("retry").expect(200)).body).toEqual({ attempted: 1, failed: 0 });
          expect((await online("retry").expect(200)).body).toEqual({ attempted: 0, failed: 0 });
          await online("orders/B/confirm", { paymentId: paymentB }).expect(200);
          expect(await stock()).toBe(4);
          const { cancelSale, recordSaleRefund } =
            await import("../services/sales/saleCancellationService.js");
          const { buildDailyClosurePayload } =
            await import("../services/dailySalesClosureService.js");
          const opts = { prisma: tenant, userId, saleId: onlineId, timeZone: "America/Santiago" };
          const p = await tenant.payment.findFirstOrThrow({ where: { saleId: onlineId } });
          const summary = (web: boolean) =>
            buildDailyClosurePayload(occurredOn, userId, tenant, randomUUID(), opts.timeZone, web);
          const before = await summary(true);
          const physical = await summary(false);
          await cancelSale({ ...opts, body: { reason: "Prueba local", restock: {} } });
          await recordSaleRefund({ ...opts, body: { paymentId: p.paymentId } });
          expect(await summary(false)).toMatchObject({
            dailySalesTotalRefunds: physical.dailySalesTotalRefunds,
            dailySalesCancelledCount: physical.dailySalesCancelledCount,
          });
          expect(await summary(true)).toMatchObject({
            dailySalesTotalRefunds: before.dailySalesTotalRefunds + 10000,
            dailySalesCancelledCount: before.dailySalesCancelledCount + 1,
          });
        } finally {
          later.mockRestore();
        }
      }
      await manage("/" + storeKey.body.key.id, "delete")
        .set("X-AppsFly-Business-Id", "otro-negocio")
        .expect(403);
      await manage("/" + storeKey.body.key.id, "delete").expect(204);
      expect(
        (await tenant.productStock.findFirstOrThrow({ where: { productId: product.productId } }))
          .webAllocation,
      ).toBeNull();
      const unlinked = await request(app)
        .get("/api/store-connection/channels?totals=1")
        .set("Authorization", "Bearer " + token)
        .set("X-AppsFly-Business-Id", businessId)
        .expect(200);
      expect(unlinked.body).toEqual({ enabled: false });
      await online("orders", basket).expect(401);
      expect((await status(businessId)).body.store).toBeNull();
      await online("connect", { origin: storeOrigin }).expect(401);
      const rotated = await createStore().expect(201);
      await post("store/connect", { origin: storeOrigin }, rotated.body.secret).expect(200);
      expect(
        (
          await post("store/orders/A/confirm", { paymentId: paymentA }, rotated.body.secret).expect(
            200,
          )
        ).body.id,
      ).toBe(onlineId);
      const listed = await manage("", "get").expect(200);
      expect(listed.body.keys.find((entry: { id: string }) => entry.id === keyId)).toMatchObject({
        lastUsedAt: expect.any(String),
      });
      expect(JSON.stringify(listed.body)).not.toContain(key);
      await manage(`/${keyId}`, "delete").expect(204);
      await post("customers", customer).expect(401);
    },
    45_000,
  );
});
