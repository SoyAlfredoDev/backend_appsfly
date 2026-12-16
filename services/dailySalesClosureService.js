import { randomUUID } from 'crypto';
import { getDailySaleByDateService } from './dailySalesService.js';
import { businessDayBoundsUtc, DEFAULT_BUSINESS_TIMEZONE } from '../libs/businessTimezone.js';
import { closedSaleAmounts, closedSalesWhere } from './financial/closedSales.js';
import { parseClosureDay, resolveClosureCashCount } from './financial/dailyClosure.js';
import {
    CASH_PAYMENT_METHOD,
    closureSnapshot,
    CashBookError,
    sumCashBalance,
    parseStoredAmount,
    TRANSACTION_TYPES,
} from './financial/cashBook.js';

function sumPaymentsByMethod(payments, method) {
    return payments
        .filter((p) => p.paymentMethod === String(method))
        .reduce((acc, p) => acc + (p.paymentAmount || 0), 0);
}

export async function buildDailyClosurePayload(
    dailySalesDay,
    createdByUserId,
    prisma,
    dailySalesId = randomUUID(),
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
    web = false,
) {
    const { start, endExclusive } = businessDayBoundsUtc(dailySalesDay, timeZone);
    const createdAt = { gte: start, lt: endExclusive };
    const saleChannel = web ? 'WEB' : { not: 'WEB' };
    const [sales, payments, cancellations, allRefunds] = await Promise.all([
        prisma.sale.findMany({
            where: closedSalesWhere(start, endExclusive, web),
            select: {
                SaleDetail: { select: { saleDetailTotal: true } },
                Payment: {
                    where: { createdAt: { lt: endExclusive } },
                    select: { paymentAmount: true },
                },
            },
        }),
        prisma.payment.findMany({
            where: { createdAt, Sale: { saleChannel } },
            select: { paymentMethod: true, paymentAmount: true },
        }),
        prisma.sale.aggregate({
            where: { saleCancelledAt: createdAt, saleChannel },
            _count: true,
            _sum: { saleTotal: true },
        }),
        prisma.transactions.findMany({
            where: { createdAt, transactionType: TRANSACTION_TYPES.SALE_REFUND },
            select: { transactionNewValue: true, transactionRecordId: true },
        }),
    ]);
    const webPayments = new Set(allRefunds.length ? (await prisma.payment.findMany({
        where: { paymentId: { in: allRefunds.map(r => r.transactionRecordId) }, Sale: { saleChannel: 'WEB' } },
        select: { paymentId: true }
    })).map(p => p.paymentId) : []);
    const refunds = allRefunds.filter(r => webPayments.has(r.transactionRecordId) === web);
    let totalSales = 0;
    let pendingSalesBalance = 0;
    for (const sale of sales) {
        const { total, pending } = closedSaleAmounts(sale);
        totalSales += total;
        pendingSalesBalance += pending;
    }
    const totalIncome = payments.reduce((total, payment) => total + payment.paymentAmount, 0);

    return {
        dailySalesId,
        dailySalesDay,
        dailySalesNumberOfSales: sales.length,
        dailySalesTotalSales: totalSales,
        dailySalesTotalIncome: totalIncome,
        dailySalesTotalRefunds: refunds.reduce((sum, row) => sum + parseStoredAmount(row.transactionNewValue).amount, 0),
        dailySalesCancelledCount: cancellations._count,
        dailySalesCancelledTotal: cancellations._sum.saleTotal ?? 0,
        dailySalesDetailIncome: {
            0: sumPaymentsByMethod(payments, 0),
            1: sumPaymentsByMethod(payments, 1),
            2: sumPaymentsByMethod(payments, 2),
            3: sumPaymentsByMethod(payments, 3),
            pendingSalesBalance,
        },
        createdByUserId,
    };
}

async function expectedCashForDay(prisma, dailySalesDay, timeZone) {
    const { endExclusive } = businessDayBoundsUtc(dailySalesDay, timeZone);
    const rows = await prisma.transactions.findMany({
        where: {
            transactionMethod: CASH_PAYMENT_METHOD,
            createdAt: { lt: endExclusive },
        },
        select: { transactionMethod: true, transactionNewValue: true },
    });
    return sumCashBalance(rows);
}

export async function createDailyClosureForDate({
    dailySalesDay,
    createdByUserId,
    prisma,
    dailySalesId,
    countedCash,
    withoutCashCount,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
}) {
    const day = parseClosureDay(dailySalesDay, timeZone);
    const counted = resolveClosureCashCount(day, timeZone, countedCash, withoutCashCount);

    const duplicate = () => new CashBookError(400, 'DUPLICATE_DATE', `Ya existe un cierre para ${day}.`);
    try {
        return await prisma.$transaction(async (tx) => {
            if (await getDailySaleByDateService(day, tx)) throw duplicate();

            const data = await buildDailyClosurePayload(day, createdByUserId, tx, dailySalesId, timeZone);
            if (!data.dailySalesNumberOfSales && !data.dailySalesCancelledCount && !data.dailySalesTotalRefunds) {
                throw new CashBookError(400, 'NO_SALES', `No hay actividad de ventas registrada para ${day}. No se puede generar cierre.`);
            }

            const expected = await expectedCashForDay(tx, day, timeZone);
            const record = { ...data, ...closureSnapshot(expected, counted) };
            const { count } = await tx.dailySales.createMany({ data: [record], skipDuplicates: true });
            if (!count) {
                if (await getDailySaleByDateService(day, tx)) throw duplicate();
                throw new CashBookError(409, 'CLOSURE_ID_CONFLICT', 'Ya existe un cierre con ese identificador.');
            }
            return tx.dailySales.findUniqueOrThrow({ where: { dailySalesId: record.dailySalesId } });
        }, { isolationLevel: "Serializable" });
    } catch (error) {
        if (error.code === "P2034" && await getDailySaleByDateService(day, prisma)) throw duplicate();
        throw error;
    }
}
