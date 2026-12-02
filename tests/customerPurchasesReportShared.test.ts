import { describe, expect, it, vi } from "vitest";
import { getCustomerPurchasesReport } from "../services/customers/customerPurchasesReport.js";
import { createSharedTenantClient } from "../services/database/sharedTenantClient.js";
import type { PrismaClient as BusinessPrismaClient } from "../src/generated/business/index.js";
import type { Prisma, PrismaClient as SharedPrismaClient } from "../src/generated/shared/index.js";

describe("reporte de compras sobre el cliente compartido", () => {
  it("conserva el contexto RLS de cada negocio durante ambas lecturas de la misma transacción", async () => {
    function beginTransaction() {
      let activeBusiness: string | null = null;
      function buyer() {
        if (!activeBusiness) throw new Error("La consulta requiere el contexto de RLS");
        return {
          customerId: "same-customer-id",
          customerDocumentNumber: "12.345.678-9",
          customerFirstName: activeBusiness,
          customerLastName: "Pruebas",
          customerDocumentType: "rut",
          customerCodePhoneNumber: null,
          customerPhoneNumber: null,
        };
      }

      return {
        $executeRaw: vi.fn(async (sql: TemplateStringsArray, businessId: string) => {
          expect(sql.join("")).toContain("set_config('app.current_business_id'");
          activeBusiness = businessId;
          return 1;
        }),
        sale: {
          findMany: vi.fn(async (input: Prisma.SaleFindManyArgs) => {
            expect(input.select?.customer).toEqual(
              expect.objectContaining({ select: expect.any(Object) }),
            );
            expect(input.select?.WorkOrder).toEqual({ select: { workOrderNumber: true } });
            return [
              {
                createdAt: new Date("2025-10-15T20:00:00Z"),
                saleTotal: 10000,
                customer: buyer(),
                WorkOrder: [{ workOrderNumber: `OT-${activeBusiness}` }],
              },
            ];
          }),
        },
        customer: {
          findMany: vi.fn(async (input: Prisma.CustomerFindManyArgs) => {
            expect(input.where?.Sale?.some?.saleCancelledAt).toBeNull();
            const customer = buyer();
            return activeBusiness === "Negocio B" ? [customer] : [];
          }),
        },
      };
    }

    const transactions: ReturnType<typeof beginTransaction>[] = [];
    const base = {
      $transaction: vi.fn(
        async (
          callback: (trans: ReturnType<typeof beginTransaction>) => Promise<unknown>,
          options,
        ) => {
          expect(options).toMatchObject({ isolationLevel: "RepeatableRead" });
          const transaction = beginTransaction();
          transactions.push(transaction);
          return callback(transaction);
        },
      ),
    } as unknown as SharedPrismaClient;
    const options = {
      startDate: "2025-01-01",
      endDate: "2025-12-31",
      timeZone: "America/Santiago",
      includeWorkOrder: true,
      excludeRepurchases: true,
      now: new Date("2026-12-02T17:00:00Z"),
    };
    const [a, b] = await Promise.all(
      ["Negocio A", "Negocio B"].map(async (businessId) =>
        getCustomerPurchasesReport(
          createSharedTenantClient(base, businessId) as unknown as BusinessPrismaClient,
          options,
        ),
      ),
    );

    expect(a.rows).toMatchObject([{ firstName: "Negocio A", workOrder: "OT-Negocio A" }]);
    expect(a.excludedRepurchases).toBe(0);
    expect(b.rows).toEqual([]);
    expect(b.excludedRepurchases).toBe(1);
    expect(transactions).toHaveLength(2);
    for (const transaction of transactions) {
      expect(transaction.sale.findMany).toHaveBeenCalledOnce();
      expect(transaction.customer.findMany).toHaveBeenCalledOnce();
    }
  });
});
