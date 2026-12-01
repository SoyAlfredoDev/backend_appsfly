import type { Request, Response } from "express";
import { DEFAULT_BUSINESS_TIMEZONE } from "../../libs/businessTimezone.js";
import {
  cancelSale,
  previewSaleCancellation,
  recordSaleRefund,
  SaleCancellationError,
} from "./saleCancellationService.js";

function sendError(res: Response, error: unknown) {
  if (error instanceof SaleCancellationError) {
    return res.status(error.statusCode).json({ code: error.code, message: error.message });
  }
  const prismaError = error as { code?: unknown; meta?: { target?: unknown } } | null;
  const code = prismaError?.code;
  if (code === "P2034" || code === "P2025") {
    return res.status(409).json({
      code: "SALE_CHANGED",
      message: "La venta o la caja cambió. Recarga e intenta nuevamente.",
    });
  }
  if (
    code === "P2002" &&
    Array.isArray(prismaError?.meta?.target) &&
    prismaError.meta.target.includes("saleCreditNoteFolio")
  ) {
    return res.status(409).json({
      code: "CREDIT_NOTE_ALREADY_LINKED",
      message: "El folio de la nota de crédito ya está vinculado a otra anulación.",
    });
  }
  console.error("Error procesando anulación de venta:", error);
  return res.status(500).json({
    code: "SALE_CANCELLATION_FAILED",
    message: "No se pudo completar la operación. Intenta nuevamente.",
  });
}

export async function previewSaleCancellationController(
  req: Request<{ id: string }>,
  res: Response,
) {
  try {
    if (!req.prisma) throw new Error("Missing tenant database");
    return res.json(
      await previewSaleCancellation(
        req.prisma,
        req.params.id,
        req.businessTimezone ?? DEFAULT_BUSINESS_TIMEZONE,
      ),
    );
  } catch (error) {
    return sendError(res, error);
  }
}

export function saleCancellationMutation(operation: typeof cancelSale | typeof recordSaleRefund) {
  return async (req: Request<{ id: string }, unknown, unknown>, res: Response) => {
    try {
      const userId = req.user?.payload?.id;
      if (!req.prisma || !userId) throw new Error("Missing tenant context");
      return res.json(
        await operation({
          prisma: req.prisma,
          saleId: req.params.id,
          userId,
          timeZone: req.businessTimezone ?? DEFAULT_BUSINESS_TIMEZONE,
          body: req.body,
        }),
      );
    } catch (error) {
      return sendError(res, error);
    }
  };
}
