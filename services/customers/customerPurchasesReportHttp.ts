import type { Request, Response } from "express";
import { z } from "zod";
import { DEFAULT_BUSINESS_TIMEZONE } from "../../libs/businessTimezone.js";
import { getCustomerPurchasesReport } from "./customerPurchasesReport.js";

const reportQuery = z.object({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  excludeRepurchases: z.enum(["true", "false"]).optional(),
});

export async function customerPurchasesReportController(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const parsed = reportQuery.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_CUSTOMER_PURCHASES_FILTER",
      error: "Indica dos fechas válidas y revisa el filtro de recompra.",
    });
  }

  const { startDate, endDate, excludeRepurchases } = parsed.data;
  if (startDate > endDate) {
    return res.status(400).json({
      code: "INVALID_DATE_ORDER",
      error: "La fecha Desde debe ser igual o anterior a la fecha Hasta.",
    });
  }

  try {
    if (!req.prisma) throw new Error("Missing tenant database");
    return res.json(
      await getCustomerPurchasesReport(req.prisma, {
        startDate,
        endDate,
        excludeRepurchases: excludeRepurchases === "true",
        includeWorkOrder: req.tenantBusinessType === "optics",
        timeZone: req.businessTimezone ?? DEFAULT_BUSINESS_TIMEZONE,
      }),
    );
  } catch (error) {
    console.error(
      "(customerPurchasesReport):",
      error instanceof Error ? error.name : "Unknown error",
    );
    return res.status(500).json({
      code: "CUSTOMER_PURCHASES_REPORT_FAILED",
      error: "No se pudo generar el reporte de clientes por compras. Intenta nuevamente.",
    });
  }
}
