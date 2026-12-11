import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  subscription: { findMany: vi.fn().mockResolvedValue([]) },
  subscriptionPayment: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn() },
  plan: {
    findMany: vi.fn().mockResolvedValue([
      { planId: "P005", planName: "Start", planPrice: 24990, planCurrency: "CLP" },
      { planId: "P006", planName: "Pro", planPrice: 39990, planCurrency: "CLP" },
    ]),
  },
}));
vi.mock("../dbGeneral.js", () => ({ generalPrisma: db }));

import {
  getBusinessSubscriptionAdminView,
  recordBusinessLinkPayment,
} from "../services/billing/adminBusinessSubscription.js";

describe("retired shared subscription links", () => {
  it("does not offer a shared link on the business or its assignable plans", async () => {
    const view = await getBusinessSubscriptionAdminView("business");
    expect(view.billing.checkoutUrl).toBeNull();
    expect(view.assignablePlans).toMatchObject([{ checkoutUrl: null }, { checkoutUrl: null }]);
  });

  it("prevents an old admin client from recording a payment without provider evidence", async () => {
    await expect(recordBusinessLinkPayment()).rejects.toMatchObject({
      statusCode: 409,
      code: "PAYMENT_LINK_NOT_AVAILABLE",
    });
    expect(db.subscriptionPayment.create).not.toHaveBeenCalled();
  });
});
