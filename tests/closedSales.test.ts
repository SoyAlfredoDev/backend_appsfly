import { describe, expect, it, vi } from "vitest";
import { cleanupDailySalesDuplicates } from "../services/dailySalesCleanupService.js";
import { closedSaleAmounts, savedPendingSalesBalance } from "../services/financial/closedSales.js";

describe("cierres de venta y ajustes", () => {
  it("conserva la lectura de cierres históricos y respeta un saldo nuevo de cero", () => {
    const closure = { dailySalesTotalSales: 10000, dailySalesTotalIncome: 5000 };
    expect(savedPendingSalesBalance(closure)).toBe(5000);
    expect(
      savedPendingSalesBalance({
        ...closure,
        dailySalesDetailIncome: { pendingSalesBalance: 0 },
      }),
    ).toBe(0);
  });

  it("un abono en exceso de una venta no reduce el saldo de otra", () => {
    const sale = closedSaleAmounts({
      SaleDetail: [{ saleDetailTotal: 1000 }],
      Payment: [{ paymentAmount: 1500 }],
    });
    expect(sale).toEqual({ total: 1000, paid: 1500, pending: 0 });
  });

  it.each([{ dailySalesCancelledCount: 1 }, { dailySalesTotalRefunds: 2000 }])(
    "la limpieza conserva un cierre con ajustes y sin ventas vigentes (%o)",
    async (adjustment) => {
      const closure = {
        dailySalesId: "closure",
        dailySalesDay: "2026-12-01",
        ...adjustment,
      };
      const prisma = {
        $queryRawUnsafe: vi.fn().mockResolvedValue([{ count: 0 }]),
        dailySales: {
          findMany: vi.fn().mockResolvedValue([closure]),
          delete: vi.fn(),
          update: vi.fn(),
        },
      };
      const result = await cleanupDailySalesDuplicates(prisma, { dryRun: true });
      expect(result).toMatchObject({ keptCount: 1, removedNoSalesCount: 0 });
      expect(prisma.dailySales.delete).not.toHaveBeenCalled();
      expect(prisma.dailySales.update).not.toHaveBeenCalled();
    },
  );
});
