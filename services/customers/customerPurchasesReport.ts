import { businessDateRangeBoundsUtc, sanitizeTimezone } from "../../libs/businessTimezone.js";
import { normalizeRut } from "../../libs/chileRut.js";
import type { Prisma, PrismaClient } from "../../src/generated/business/index.js";

const customerSelect = {
  customerId: true,
  customerFirstName: true,
  customerLastName: true,
  customerDocumentType: true,
  customerDocumentNumber: true,
  customerCodePhoneNumber: true,
  customerPhoneNumber: true,
} satisfies Prisma.CustomerSelect;

type Customer = Prisma.CustomerGetPayload<{ select: typeof customerSelect }>;
type PeriodSale = {
  createdAt: Date;
  saleTotal: number;
  saleComment?: string | null;
  customer: Customer;
  WorkOrder?: { workOrderNumber: string | null }[];
};

type ReportOptions = {
  startDate: string;
  endDate: string;
  timeZone: string;
  excludeRepurchases: boolean;
  includeWorkOrder: boolean;
  now?: Date;
};

export type CustomerPurchaseRow = {
  firstName: string;
  lastName: string;
  phone: string | null;
  purchaseDate: string;
  workOrder: string | null;
  amount: number;
};

export type CustomerPurchasesReport = {
  reportType: "customer-purchases";
  period: { startDate: string; endDate: string };
  includeWorkOrder: boolean;
  rows: CustomerPurchaseRow[];
  review: (CustomerPurchaseRow & { reason: string })[];
  excludedRepurchases: number;
};

function identity(customer: Customer) {
  const type = customer.customerDocumentType?.trim().toLowerCase() ?? "";
  const rut = normalizeRut(customer.customerDocumentNumber).replace(/^0+/, "");
  // Older records can have a mistyped check digit or a placeholder.
  if (
    ["", "rut", "run"].includes(type) &&
    /^\d{5,9}[0-9K]$/.test(rut) &&
    new Set(rut).size > 1 &&
    rut !== "123456789" &&
    rut !== "123456785"
  ) {
    return `rut:${rut}`;
  }
  return `id:${customer.customerId}`;
}

function nameWords(customer: Customer): string[] {
  return (
    `${customer.customerFirstName} ${customer.customerLastName}`
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function namesConflict(customers: Customer[]) {
  const names = customers.map(nameWords).filter((words) => words.length >= 2);
  return names.some((a, index) =>
    names.slice(index + 1).some((b) => !a.some((word) => b.includes(word))),
  );
}

function displayPhone(customer: Customer) {
  const raw = customer.customerPhoneNumber?.trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  const country = customer.customerCodePhoneNumber?.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("56")) return `+56 ${digits.slice(2)}`;
  return country && digits.length === 9 ? `+${country} ${digits}` : raw;
}

function phoneAndName(customer: Customer) {
  const digits = customer.customerPhoneNumber?.replace(/\D/g, "") ?? "";
  const phone = digits.length === 11 && digits.startsWith("56") ? digits.slice(2) : digits;
  const name = nameWords(customer);
  if (phone.length < 8 || new Set(phone).size < 2 || name.length < 2) return null;
  return `${name.join(" ")}:${phone}`;
}

function workOrderReferences(sale: PeriodSale) {
  const registered = (sale.WorkOrder ?? [])
    .map(({ workOrderNumber }) => workOrderNumber?.trim())
    .filter(Boolean);
  const values = registered.length
    ? registered
    : Array.from(
        (sale.saleComment ?? "").matchAll(
          /(?<![\p{L}\p{N}])(?:o\.?t\.?|orden(?:\s+de)?\s+trabajo)[\s#:º°.-]+([a-z]{0,5}-?\d{2,12})(?![\p{L}\p{N}])/giu,
        ),
        ([, reference]) => reference.toUpperCase(),
      );
  return [...new Set(values)].sort().join(", ") || null;
}

function append<T>(groups: Map<string, T[]>, key: string, value: T) {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

function groupPurchases(
  periodSales: PeriodSale[],
  laterCustomers: Customer[],
  options: ReportOptions,
) {
  const groups = new Map<string, PeriodSale[]>();
  const laterByIdentity = new Map<string, Customer[]>();
  const otherIdentitiesByPhone = new Map<string, Set<string>>();
  const visited = new Set<string>();
  for (const sale of periodSales) {
    // The query sorts most recent first. Retain the latest purchase of each ficha.
    if (visited.has(sale.customer.customerId)) continue;
    visited.add(sale.customer.customerId);
    append(groups, identity(sale.customer), sale);
  }
  for (const customer of laterCustomers) append(laterByIdentity, identity(customer), customer);
  for (const customer of [
    ...[...groups.values()].flatMap((group) => group.map((sale) => sale.customer)),
    ...laterCustomers,
  ]) {
    const signature = phoneAndName(customer);
    if (!signature) continue;
    const keys = otherIdentitiesByPhone.get(signature) ?? new Set<string>();
    keys.add(identity(customer));
    otherIdentitiesByPhone.set(signature, keys);
  }

  const formatDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: sanitizeTimezone(options.timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  function toRow(sale: PeriodSale): CustomerPurchaseRow {
    return {
      firstName: sale.customer.customerFirstName.trim(),
      lastName: sale.customer.customerLastName.trim(),
      phone: displayPhone(sale.customer),
      purchaseDate: formatDate.format(sale.createdAt),
      workOrder: options.includeWorkOrder ? workOrderReferences(sale) : null,
      amount: sale.saleTotal,
    };
  }

  const rows: CustomerPurchaseRow[] = [];
  const review: CustomerPurchasesReport["review"] = [];
  let excludedRepurchases = 0;
  for (const [key, group] of groups) {
    const later = laterByIdentity.get(key) ?? [];
    const customers = group.map(({ customer }) => customer);
    if (namesConflict([...customers, ...later])) {
      review.push(
        ...group.map((sale) => ({
          ...toRow(sale),
          reason: "Mismo RUT en fichas con nombres distintos. Confirma la identidad.",
        })),
      );
      continue;
    }
    if (later.length) {
      excludedRepurchases++;
      continue;
    }
    if (
      customers.some(
        (customer) => (otherIdentitiesByPhone.get(phoneAndName(customer) ?? "")?.size ?? 0) > 1,
      )
    ) {
      review.push(
        ...group.map((sale) => ({
          ...toRow(sale),
          reason: "El nombre y teléfono coinciden con otra ficha. Confirma si es la misma persona.",
        })),
      );
      continue;
    }
    const row = toRow(group[0]);
    row.phone ??= customers.map(displayPhone).find(Boolean) ?? null;
    rows.push(row);
  }
  return { rows, review, excludedRepurchases };
}

export async function getCustomerPurchasesReport(
  prisma: Pick<PrismaClient, "$transaction">,
  options: ReportOptions,
): Promise<CustomerPurchasesReport> {
  const {
    startDate,
    endDate,
    timeZone,
    includeWorkOrder,
    excludeRepurchases,
    now = new Date(),
  } = options;
  const { start, endExclusive } = businessDateRangeBoundsUtc(startDate, endDate, timeZone);

  const { periodSales, laterCustomers } = await prisma.$transaction(
    async (tx) => {
      const periodSales = await tx.sale.findMany({
        where: {
          saleCancelledAt: null,
          saleTotal: { gt: 0 },
          createdAt: { gte: start, lt: endExclusive, lte: now },
          customer: { isWalkIn: false },
        },
        select: {
          createdAt: true,
          saleTotal: true,
          customer: { select: customerSelect },
          saleComment: includeWorkOrder,
          WorkOrder: includeWorkOrder ? { select: { workOrderNumber: true } } : false,
        },
        orderBy: [{ createdAt: "desc" }, { saleId: "desc" }],
      });
      const laterCustomers =
        excludeRepurchases && periodSales.length && endExclusive <= now
          ? await tx.customer.findMany({
              where: {
                isWalkIn: false,
                Sale: {
                  some: { saleCancelledAt: null, createdAt: { gte: endExclusive, lte: now } },
                },
              },
              select: customerSelect,
            })
          : [];
      return { periodSales, laterCustomers };
    },
    { isolationLevel: "RepeatableRead" },
  );

  return {
    reportType: "customer-purchases",
    period: { startDate, endDate },
    includeWorkOrder,
    ...groupPurchases(periodSales, laterCustomers, options),
  };
}
