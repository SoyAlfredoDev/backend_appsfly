import { Router } from "express";
import { authRequired } from "../middlewares/auth.middleware.js";
import { dbSelectorMiddleware } from "../middlewares/dbSelectorMiddleware.js";
import { requireTenantAdmin } from "../middlewares/tenantRole.middleware.js";
import { generateReportController } from "../controllers/reports.controller.js";
import { customerPurchasesReportController } from "../services/customers/customerPurchasesReportHttp.js";

import { itemSalesCatalogController, itemSalesReportController } from "../services/sales/itemSalesReportHttp.js";

const router = Router();

router.get(
    "/reports/customer-purchases",
    authRequired,
    dbSelectorMiddleware,
    requireTenantAdmin,
    customerPurchasesReportController,
);

router.get(
    "/reports/item-sales/catalog",
    authRequired,
    dbSelectorMiddleware,
    requireTenantAdmin,
    itemSalesCatalogController,
);

router.get(
    "/reports/item-sales",
    authRequired,
    dbSelectorMiddleware,
    requireTenantAdmin,
    itemSalesReportController,
);

router.get(
    "/reports/:type",
    authRequired,
    dbSelectorMiddleware,
    requireTenantAdmin,
    generateReportController,
);

export default router;
