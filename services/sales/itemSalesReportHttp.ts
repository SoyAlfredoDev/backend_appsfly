import type { Request, Response } from "express";
import { z } from "zod";
import { DEFAULT_BUSINESS_TIMEZONE } from "../../libs/businessTimezone.js";
import { getItemSalesReport, searchItemSalesCatalog } from "./itemSalesReport.js";

const catalogQuery = z.object({ q: z.string().trim().min(1).max(120) });
const reportQuery = z.object({
  itemId: z.string().trim().min(1).max(128),
  itemKind: z.enum(["product", "service"]),
  channel: z.enum(["WEB", "PHYSICAL"]).optional(),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  page: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number)
    .optional(),
});

export async function itemSalesCatalogController(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const parsed = catalogQuery.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_ITEM_CATALOG_SEARCH",
      error: "Escribe un nombre o SKU de hasta 120 caracteres.",
    });
  }

  try {
    if (!req.prisma) throw new Error("Missing tenant database");
    return res.json(await searchItemSalesCatalog(req.prisma, parsed.data.q));
  } catch (error) {
    console.error("(itemSalesCatalog):", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({
      code: "ITEM_CATALOG_SEARCH_FAILED",
      error: "No se pudo buscar en el catálogo. Intenta nuevamente.",
    });
  }
}

export async function itemSalesReportController(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const parsed = reportQuery.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      code: "INVALID_ITEM_SALES_FILTER",
      error: "Selecciona un producto o servicio e ingresa dos fechas válidas.",
    });
  }
  if (parsed.data.startDate > parsed.data.endDate) {
    return res.status(400).json({
      code: "INVALID_DATE_ORDER",
      error: "La fecha de inicio debe ser igual o anterior a la fecha de fin.",
    });
  }

  try {
    if (!req.prisma) throw new Error("Missing tenant database");
    const data = await getItemSalesReport(req.prisma, {
      ...parsed.data,
      page: parsed.data.page ?? 1,
      timeZone: req.businessTimezone ?? DEFAULT_BUSINESS_TIMEZONE,
    });
    if (!data) {
      return res.status(404).json({
        code: "ITEM_NOT_FOUND",
        error: "El producto o servicio no está disponible en este negocio.",
      });
    }
    return res.json(data);
  } catch (error) {
    console.error("(itemSalesReport):", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({
      code: "ITEM_SALES_REPORT_FAILED",
      error: "No se pudo generar el reporte. Intenta nuevamente.",
    });
  }
}
