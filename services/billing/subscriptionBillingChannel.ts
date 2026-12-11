import { findOpticsPlan, PLAN_IDS } from "./opticsPlanCatalog.js";
import { hasOpenMercadoPagoMandate } from "./subscriptionLifecycle.js";

export type BillingChannel = "NONE" | "TRIAL" | "PAYMENT_LINK" | "PREAPPROVAL";

export type SubscriptionBillingSnapshot = {
  subscriptionPlanId: string;
  subscriptionPaymentMethod: string | null;
  mpPreapprovalId: string | null;
  mpPreapprovalStatus: string | null;
  subscriptionStatus: string;
  subscriptionEndDate: Date | string;
};

export type SubscriptionBillingView = {
  channel: BillingChannel;
  needsLink: boolean;
  checkoutUrl: string | null;
  label: string;
  detail: string;
};

function accessStillValid(subscription: SubscriptionBillingSnapshot): boolean {
  if (!["ACTIVE", "CANCELLED"].includes(subscription.subscriptionStatus)) return false;
  return new Date(subscription.subscriptionEndDate) > new Date();
}

function isTrial(subscription: SubscriptionBillingSnapshot): boolean {
  return (
    subscription.subscriptionPlanId === PLAN_IDS.trial ||
    subscription.subscriptionPaymentMethod === "PROMO_FREE_TRIAL"
  );
}

export function canAdminAssignPlan(
  planId: string,
  currentPlanId: string | null | undefined,
): boolean {
  if (currentPlanId && planId === currentPlanId) return true;
  if (planId === PLAN_IDS.trial) return true;
  return findOpticsPlan(planId)?.forSale === true;
}

export function describeSubscriptionBilling(input: {
  subscription: SubscriptionBillingSnapshot | null;
  linkPaymentPlanIds: string[];
}): SubscriptionBillingView {
  const subscription = input.subscription;
  if (!subscription) {
    return {
      channel: "NONE",
      needsLink: true,
      checkoutUrl: null,
      label: "Sin suscripción",
      detail: "El negocio puede elegir un plan desde su cuenta en AppsFly.",
    };
  }

  const paidByLink = input.linkPaymentPlanIds.includes(subscription.subscriptionPlanId);
  const preapprovalStatus = subscription.mpPreapprovalStatus
    ? ` Estado en Mercado Pago: ${subscription.mpPreapprovalStatus}.`
    : "";

  if (hasOpenMercadoPagoMandate(subscription)) {
    return {
      channel: "PREAPPROVAL",
      needsLink: false,
      checkoutUrl: null,
      label: "Cobro recurrente de Mercado Pago",
      detail: `Gestiona el cobro desde la suscripción existente. Si un cobro falla, Mercado Pago puede reintentarlo.${preapprovalStatus}`,
    };
  }

  if (isTrial(subscription) && accessStillValid(subscription)) {
    return {
      channel: "TRIAL",
      needsLink: false,
      checkoutUrl: null,
      label: "Prueba vigente",
      detail: "El negocio puede programar el primer cobro desde su cuenta en AppsFly.",
    };
  }

  if (paidByLink) {
    return {
      channel: "PAYMENT_LINK",
      needsLink: false,
      checkoutUrl: null,
      label: "Suscrito con link de Mercado Pago",
      detail: "Revisa en Mercado Pago si el mandato anterior aún tiene renovaciones programadas.",
    };
  }

  if (findOpticsPlan(subscription.subscriptionPlanId)?.forSale && !isTrial(subscription)) {
    return {
      channel: "PAYMENT_LINK",
      needsLink: true,
      checkoutUrl: null,
      label: "Contratación desde AppsFly",
      detail: "El negocio puede iniciar un checkout asociado a su cuenta desde AppsFly.",
    };
  }

  if (isTrial(subscription)) {
    return {
      channel: "TRIAL",
      needsLink: true,
      checkoutUrl: null,
      label: "Prueba terminada",
      detail: "El negocio puede elegir Start o Pro desde su cuenta en AppsFly.",
    };
  }

  return {
    channel: "NONE",
    needsLink: false,
    checkoutUrl: null,
    label: "Plan sin link de cobro",
    detail: "Este plan no tiene un link de Mercado Pago vigente.",
  };
}
