import { closedSaleAmounts, closedSalesWhere, savedPendingSalesBalance } from './financial/closedSales.js';
import { getPaymentByDateService } from './paymentsService.js';
import {
    applyHourlySale,
    businessDayBoundsUtc,
    closureDayKey,
    DEFAULT_BUSINESS_TIMEZONE,
    hourInTimezone,
} from '../libs/businessTimezone.js';

/**
 * Detalle de un cierre diario: ventas del día operativo del negocio,
 * desglose horario y totales del registro de cierre.
 */
export async function getDailySaleDetailService(
    id,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) {
    const closure = await prisma.dailySales.findUnique({
        where: { dailySalesId: id },
        include: {
            user: {
                select: {
                    userFirstName: true,
                    userLastName: true,
                },
            },
        },
    });

    if (!closure) return null;

    const day = closureDayKey(closure.dailySalesDay);
    let sales = [];
    if (day) {
        const { start, endExclusive } = businessDayBoundsUtc(day, timeZone);
        sales = await prisma.sale.findMany({
            where: closedSalesWhere(start, endExclusive),
            include: {
                customer: {
                    select: {
                        customerFirstName: true,
                        customerLastName: true,
                    },
                },
                Payment: {
                    where: { createdAt: { lt: endExclusive } },
                    select: { paymentAmount: true },
                },
                SaleDetail: {
                    select: {
                        saleDetailTotal: true,
                        saleDetailQuantity: true,
                    },
                },
            },
            orderBy: { createdAt: 'asc' },
        });
    }

    const payments = day ? await getPaymentByDateService(day, day, prisma, timeZone, true) : [];

    const hourlySales = Array.from({ length: 24 }, (_, hour) => ({
        hour,
        label: `${String(hour).padStart(2, '0')}:00`,
        total: 0,
        count: 0,
    }));

    const salesSummary = sales.map((sale) => {
        const { total: saleTotal, paid, pending } = closedSaleAmounts(sale);
        applyHourlySale(
            hourlySales,
            hourInTimezone(new Date(sale.createdAt), timeZone),
            saleTotal,
        );

        return {
            saleId: sale.saleId,
            saleNumber: sale.saleNumber,
            createdAt: sale.createdAt,
            customerName: `${sale.customer?.customerFirstName ?? ''} ${sale.customer?.customerLastName ?? ''}`.trim(),
            saleTotal,
            paid,
            pending,
            itemsCount: sale.SaleDetail.reduce((acc, item) => acc + (item.saleDetailQuantity || 0), 0),
        };
    });

    const activeHours = hourlySales.filter((h) => h.total > 0);

    return {
        closure,
        sales: salesSummary,
        payments: payments ?? [],
        hourlySales:
            activeHours.length > 0
                ? hourlySales
                : hourlySales.filter((h) => h.hour >= 8 && h.hour <= 22),
        totals: {
            sales: closure.dailySalesTotalSales ?? 0,
            income: closure.dailySalesTotalIncome ?? 0,
            refunds: closure.dailySalesTotalRefunds ?? 0,
            netIncome: (closure.dailySalesTotalIncome ?? 0) - (closure.dailySalesTotalRefunds ?? 0),
            cancelledCount: closure.dailySalesCancelledCount ?? 0,
            cancelledTotal: closure.dailySalesCancelledTotal ?? 0,
            pending: savedPendingSalesBalance(closure),
            transactions: closure.dailySalesNumberOfSales ?? 0,
        },
        meta: { timeZone, day },
    };
}
