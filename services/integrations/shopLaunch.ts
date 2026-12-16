import type { Prisma } from "../../src/generated/general/index.js";
import { randomUUID } from "node:crypto";
import { generalPrisma } from "../../dbGeneral.js";
import { addCalendarMonths } from "../billing/subscriptionLifecycle.js";
import { findOpticsPlan, PLAN_IDS, publicFeatureLabels } from "../billing/opticsPlanCatalog.js";
import { IntegrationError, inputText } from "./operations.js";
import { shopEnabled } from "./shopStock.js";

// Local go-live simulation. The merchant never supplies the beneficiary or dates.
export async function launchShop() {
  if (!shopEnabled()) throw new IntegrationError(404, "PILOT_DISABLED", "Piloto desactivado.");
  const subscriptionBusinessId = inputText(process.env.SHOP_BUSINESS_ID, 100);
  const subscriptionPlanId = PLAN_IDS.start;
  return generalPrisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT "businessId" FROM "Business" WHERE "businessId" = ${subscriptionBusinessId} FOR UPDATE`;
    const owner = await tx.userBusiness.findFirst({
      where: { userBusinessBusinessId: subscriptionBusinessId, userBusinessRole: "ADMIN" },
      orderBy: { userBusinessUserId: "asc" },
    });
    const plan = await tx.plan.findUnique({ where: { planId: subscriptionPlanId } });
    if (!owner || !plan?.planActive)
      throw new IntegrationError(
        409,
        "LAUNCH_NOT_READY",
        "Revisa el administrador y el plan Start.",
      );
    if (
      (await tx.subscription.count({ where: { subscriptionBusinessId } })) ||
      (await tx.subscriptionPayment.count({ where: { subscriptionBusinessId } }))
    )
      throw new IntegrationError(
        409,
        "SUBSCRIPTION_HISTORY",
        "El beneficio requiere un negocio sin historial de planes.",
      );
    const start = new Date();
    return tx.subscription.create({
      data: {
        subscriptionId: randomUUID(),
        subscriptionBusinessId,
        subscriptionPlanId,
        subscriptionStartDate: start,
        subscriptionEndDate: addCalendarMonths(start, 12),
        subscriptionDuration: 12,
        subscriptionAmount: 0,
        subscriptionPaymentMethod: "AGENCY_STORE_GIFT",
        subscriptionPlanFeatures: publicFeatureLabels(findOpticsPlan(subscriptionPlanId)!),
        autoRenewEnabled: false,
        subscriptionStatus: "ACTIVE",
        createdByUserId: owner.userBusinessUserId,
      },
      select: {
        subscriptionPlanId: true,
        subscriptionStartDate: true,
        subscriptionEndDate: true,
        subscriptionAmount: true,
        autoRenewEnabled: true,
      },
    });
  });
}
