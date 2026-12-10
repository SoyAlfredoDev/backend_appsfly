import { parseStoredAmount, TRANSACTION_TYPES } from "./financial/cashBook.js";
import { assertSaleActive } from "./sales/saleCancellationService.js";
import { getTodayBusinessDate } from '../libs/businessDate.js';
import {
    businessDateRangeBoundsUtc,
    businessDayBoundsUtc,
    businessMonthBoundsUtc,
    DEFAULT_BUSINESS_TIMEZONE,
    formatBusinessInstantDate,
} from '../libs/businessTimezone.js';
import { normalizePagination, paginatedResult } from '../libs/pagination.js';

const SALE_LIST_INCLUDE = {
    customer: {
        select: {
            customerId: true,
            customerFirstName: true,
            customerLastName: true,
            isWalkIn: true,
        },
    },
    user: {
        select: {
            userId: true,
            userFirstName: true,
            userLastName: true,
        },
    },
    deliveredBy: {
        select: {
            userId: true,
            userFirstName: true,
            userLastName: true,
        },
    },
    SaleDetail: {
        select: {
            saleDetailId: true,
            saleDetailTotal: true,
            saleDetailType: true,
        },
    },
    Payment: {
        select: {
            paymentId: true,
            paymentAmount: true,
        },
    },
};

function mapSaleListRow(salesOriginal, timeZone) {
    const totalPayments = salesOriginal.Payment.reduce(
        (acc, payment) => acc + payment.paymentAmount,
        0,
    );
    const totalDetails = salesOriginal.SaleDetail.reduce(
        (acc, detail) => acc + detail.saleDetailTotal,
        0,
    );
    const saleDate = formatBusinessInstantDate(salesOriginal.createdAt, timeZone);
    return {
        ...salesOriginal,
        saleTotalPayments: totalPayments,
        saleTotal: totalDetails,
        salePendingAmount: salesOriginal.saleCancelledAt ? 0 : totalDetails - totalPayments,
        saleDate,
    };
}

export const createSale = async (data, prisma) => {
    try {
        const res = await prisma.sale.create({ data });
        return res;
    } catch (error) {
        console.error("(salesServices.js): Error creating sale:", error);
        throw error;
    }
};

export const getSales = async (prisma, options = {}) => {
    try {
        const {
            page,
            limit,
            q,
            deliveryStatus,
            deliveryByWorkOrders = false,
            defaultLimit = 50,
            maxLimit = 100,
            timeZone = DEFAULT_BUSINESS_TIMEZONE,
        } = options;

        const { skip, take, page: safePage, limit: safeLimit } = normalizePagination({
            page,
            limit,
            defaultLimit,
            maxLimit,
        });

        const where = {};
        if (deliveryStatus && deliveryStatus !== 'all') {
            where.saleCancelledAt = null;
            if (deliveryByWorkOrders) {
                // Óptica: pendiente = tiene OT no entregada; entregado = tiene OT y todas entregadas
                if (deliveryStatus === 'pending') {
                    where.WorkOrder = {
                        some: { workOrderStatus: { not: 'DELIVERED' } },
                    };
                } else {
                    where.AND = [
                        { WorkOrder: { some: {} } },
                        { WorkOrder: { none: { workOrderStatus: { not: 'DELIVERED' } } } },
                    ];
                }
            } else {
                where.saleDeliveryStatus =
                    deliveryStatus === 'pending' ? 'PENDING' : 'DELIVERED';
            }
        }

        const query = typeof q === 'string' ? q.trim() : '';
        if (query) {
            where.OR = [
                { saleNumber: { contains: query, mode: 'insensitive' } },
                {
                    customer: {
                        customerFirstName: { contains: query, mode: 'insensitive' },
                    },
                },
                {
                    customer: {
                        customerLastName: { contains: query, mode: 'insensitive' },
                    },
                },
                {
                    customer: {
                        customerDocumentNumber: { contains: query, mode: 'insensitive' },
                    },
                },
            ];
        }

        const [total, salesOriginal] = await Promise.all([
            prisma.sale.count({ where }),
            prisma.sale.findMany({
                where,
                include: SALE_LIST_INCLUDE,
                orderBy: { createdAt: 'desc' },
                skip,
                take,
            }),
        ]);

        return paginatedResult(
            salesOriginal.map((sale) => mapSaleListRow(sale, timeZone)),
            total,
            safePage,
            safeLimit,
        );
    } catch (error) {
        console.error("(salesServices.js): Error getting sales:", error);
        throw error
    }
};

const DASHBOARD_SALE_VIEWS = new Set(['today', 'todayIncome', 'month', 'pending']);

export const getSalesForDashboardView = async (
    view,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) => {
    if (!DASHBOARD_SALE_VIEWS.has(view)) {
        const error = new Error('Vista de dashboard no válida');
        error.statusCode = 400;
        throw error;
    }

    try {
        const today = getTodayBusinessDate(timeZone);
        const [year, month] = today.split('-').map(Number);
        let where = {};

        if (view === 'today' || view === 'todayIncome') {
            const { start, endExclusive } = businessDayBoundsUtc(today, timeZone);
            where = { createdAt: { gte: start, lt: endExclusive } };
        } else {
            const { start, endExclusive } = businessMonthBoundsUtc(year, month, timeZone);
            where = { createdAt: { gte: start, lt: endExclusive } };
        }

        let netIncomeBySale;
        if (view === 'todayIncome') {
            const movements = await prisma.transactions.findMany({
                where: {
                    ...where,
                    transactionTable: "Payment",
                    transactionType: { in: [TRANSACTION_TYPES.PAYMENT, TRANSACTION_TYPES.SALE_REFUND] },
                },
                select: { transactionRecordId: true, transactionNewValue: true },
            });
            const paymentIds = movements.map((movement) => movement.transactionRecordId).filter(Boolean);
            if (!paymentIds.length) return [];
            const payments = await prisma.payment.findMany({
                where: { paymentId: { in: paymentIds } },
                select: { paymentId: true, saleId: true },
            });
            const saleIds = new Map(payments.map((payment) => [payment.paymentId, payment.saleId]));
            netIncomeBySale = new Map();
            for (const movement of movements) {
                const saleId = saleIds.get(movement.transactionRecordId);
                if (!saleId) continue;
                const { amount, direction } = parseStoredAmount(movement.transactionNewValue);
                netIncomeBySale.set(saleId, (netIncomeBySale.get(saleId) ?? 0) + (direction === "OUT" ? -amount : amount));
            }
            where = { saleId: { in: [...netIncomeBySale.keys()] } };
        }
        if (view !== 'todayIncome') where.saleCancelledAt = null;
        if (view === 'pending') {
            where.salePendingAmount = { gt: 0 };
        }

        const salesOriginal = await prisma.sale.findMany({
            where,
            include: SALE_LIST_INCLUDE,
            orderBy: {
                createdAt: 'desc',
            },
        });

        return salesOriginal.map((sale) => ({
            ...mapSaleListRow(sale, timeZone),
            ...(netIncomeBySale && { netIncome: netIncomeBySale.get(sale.saleId) }),
        }));
    } catch (error) {
        console.error("(salesServices.js): Error getting dashboard sales view:", error);
        throw error;
    }
};


export const getSaleById = async (id, prisma) => {
    try {
        const res = await prisma.sale.findUnique({
            where: { saleId: id },
            include: {
                customer: {
                    select: {
                        customerId: true,
                        customerFirstName: true,
                        customerLastName: true,
                        customerEmail: true,
                        customerCodePhoneNumber: true,
                        customerPhoneNumber: true,
                        customerDocumentNumber: true,
                        isWalkIn: true,
                    }
                },
                user: {
                    select: {
                        userId: true,
                        userFirstName: true,
                        userLastName: true
                    }
                },
                cancelledBy: { select: { userFirstName: true, userLastName: true } },
                deliveredBy: {
                    select: {
                        userId: true,
                        userFirstName: true,
                        userLastName: true,
                    },
                },
                SaleDetail: {
                    select: {
                        saleDetailId: true,
                        saleDetailTotal: true,
                        saleDetailType: true,
                    },
                },
                Payment: {
                    select: {
                        paymentId: true,
                        paymentAmount: true,
                    },
                },
            }
        });
        if (!res) return null;

        const saleFinal = {
            ...res,
            saleTotalPayments: res.Payment.reduce((acc, payment) => acc + payment.paymentAmount, 0),
            saleTotal: res.SaleDetail.reduce((acc, detail) => acc + detail.saleDetailTotal, 0),
        };
        saleFinal.salePendingAmount = res.saleCancelledAt ? 0 : saleFinal.saleTotal - saleFinal.saleTotalPayments;
        return saleFinal;
    } catch (error) {
        console.error("(salesServices.js): Error getting sale by ID:", error);
        throw error;
    }
};

export const markSaleAsDelivered = async (saleId, userId, prisma) => {
    const sale = await prisma.sale.findUnique({
        where: { saleId },
        include: {
            SaleDetail: { select: { saleDetailType: true } },
        },
    });

    if (!sale) {
        const error = new Error("Venta no encontrada.");
        error.statusCode = 404;
        throw error;
    }

    assertSaleActive(sale);
    const hasProducts = sale.SaleDetail?.some(
        (detail) => detail.saleDetailType === "PRODUCT",
    );
    if (!hasProducts) {
        const error = new Error("Esta venta no incluye productos para entregar.");
        error.statusCode = 400;
        error.code = "NO_PRODUCTS_TO_DELIVER";
        throw error;
    }

    if (sale.saleDeliveryStatus !== "PENDING") {
        const error = new Error("La venta no está pendiente de entrega.");
        error.statusCode = 400;
        error.code = "INVALID_DELIVERY_STATUS";
        throw error;
    }

    return prisma.sale.update({
        where: { saleId, saleCancelledAt: null, saleDeliveryStatus: "PENDING" },
        data: {
            saleDeliveryStatus: "DELIVERED",
            saleDeliveredAt: new Date(),
            saleDeliveredByUserId: userId,
        },
        include: {
            customer: {
                select: {
                    customerId: true,
                    customerFirstName: true,
                    customerLastName: true,
                },
            },
            user: {
                select: {
                    userId: true,
                    userFirstName: true,
                    userLastName: true,
                },
            },
            deliveredBy: {
                select: {
                    userId: true,
                    userFirstName: true,
                    userLastName: true,
                },
            },
            SaleDetail: {
                select: {
                    saleDetailId: true,
                    saleDetailTotal: true,
                    saleDetailType: true,
                },
            },
            Payment: {
                select: {
                    paymentId: true,
                    paymentAmount: true,
                },
            },
        },
    });
};

export const updateSale = async (id, data, prisma) => {
    try {
        const res = await prisma.sale.update({
            where: { id: Number(id) },
            data
        });
        return res;
    } catch (error) {
        console.error("(salesServices.js): Error updating sale:", error);
        throw error;
    }
};

export const deleteSale = async (id, prisma) => {
    try {
        const res = await prisma.sale.delete({
            where: { id: Number(id) }
        });
        return res;
    } catch (error) {
        console.error("(salesServices.js): Error deleting sale:", error);
        throw error;
    }
};

export const getMonthlySales = async (
    month,
    year,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) => {
    try {
        const { start, endExclusive } = businessMonthBoundsUtc(year, month, timeZone);
        const total = await prisma.sale.aggregate({
            _sum: {
                saleTotal: true,
            },
            where: {
                saleCancelledAt: null,
                createdAt: {
                    gte: start,
                    lt: endExclusive,
                },
            },
        });
        const pendint = await prisma.sale.aggregate({
            _sum: {
                salePendingAmount: true,
            },
            where: {
                saleCancelledAt: null,
                createdAt: {
                    gte: start,
                    lt: endExclusive,
                },
            },
        });
        const data = {
            saleTotal: total._sum.saleTotal || 0,
            salePendingAmount: pendint._sum.salePendingAmount || 0
        }
        return data

    } catch (error) {
        console.log(error)

    }
};

export const getDaySales = async (
    day,
    month,
    year,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) => {
    try {
        const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const { start, endInclusive } = businessDayBoundsUtc(dateKey, timeZone);

        const salesDay = await prisma.sale.aggregate({
            _sum: {
                saleTotal: true,
            },
            where: {
                saleCancelledAt: null,
                createdAt: {
                    gte: start,
                    lte: endInclusive,
                },
            },
        });

        return salesDay._sum.saleTotal || 0;
    } catch (error) {
        console.error("(salesServices.js): Error getting day sale:", error);
        throw error;
    }
};

// get sales between two dates (inclusive), interpreted in business timezone
export const getSalesByDate = async (
    startDate,
    endDate,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) => {
    try {
        const { start, endInclusive } = businessDateRangeBoundsUtc(
            startDate,
            endDate,
            timeZone,
        );
        const sales = await prisma.sale.findMany({
            where: {
                createdAt: {
                    gte: start,
                    lte: endInclusive,
                },
            },
        });

        return sales;
    } catch (error) {
        console.error("(salesServices.js): Error getting sales by date:", error);
        throw error;
    }
};

export const countSalesService = async (prisma) => {
    try {
        const count = await prisma.sale.count({ where: { saleCancelledAt: null } });
        return count;
    } catch (error) {
        console.error("(salesServices.js): Error counting sales:", error);
        throw error;
    }
};

export const getSalesByCustomerIdService = async (customerId, prisma) => {
    try {
        const sales = await prisma.sale.findMany({
            where: { saleCustomerId: customerId }
        });
        return sales;
    } catch (error) {
        console.error("(salesServices.js): Error getting sales by customer ID:", error);
        throw error;
    }
};

export const countSalesMonthService = async (
    month,
    year,
    prisma,
    timeZone = DEFAULT_BUSINESS_TIMEZONE,
) => {
    try {
        // Validate input
        if (!month || !year) {
            throw new Error("Month and year are required");
        }

        const { start, endExclusive } = businessMonthBoundsUtc(year, month, timeZone);

        const count = await prisma.sale.count({
            where: {
                saleCancelledAt: null,
                createdAt: {
                    gte: start,
                    lt: endExclusive,
                },
            },
        });

        return count;

    } catch (error) {
        console.error("(salesServices.js): Error counting sales:", error);
        throw error;
    }
};
