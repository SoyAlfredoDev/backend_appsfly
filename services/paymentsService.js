import { assertSaleActive } from "./sales/saleCancellationService.js";


import {
    recordFinancialTransaction,
    TRANSACTION_TYPES,
    TRANSACTION_DIRECTIONS,
} from "./financial/financialLedgerService.js";
import { businessDateRangeBoundsUtc, DEFAULT_BUSINESS_TIMEZONE } from "../libs/businessTimezone.js";

export async function recordSalePayment(tx, data, saleNumber) {
    const payment = await tx.payment.create({ data });
    await recordFinancialTransaction(tx, {
        transactionType: TRANSACTION_TYPES.PAYMENT,
        transactionMethod: payment.paymentMethod,
        transactionTable: "Payment",
        transactionRecordId: payment.paymentId,
        amount: payment.paymentAmount,
        direction: TRANSACTION_DIRECTIONS.IN,
        description: saleNumber
            ? `Pago recibido — Venta #${saleNumber}`
            : "Pago recibido — Venta",
        createdByUserId: data.createdByUserId,
        meta: { saleId: payment.saleId },
    });
    return payment;
}

export const createPaymentService = async (data, prisma) => {
    try {
        return await prisma.$transaction(async (tx) => {
            const sale = await tx.sale.findUnique({
                where: { saleId: data.saleId },
                select: { saleNumber: true, saleCancelledAt: true },
            });
            assertSaleActive(sale);
            return recordSalePayment(tx, data, sale.saleNumber);
        }, { isolationLevel: "Serializable" });
    } catch (error) {
        console.error("(paymentsService.js): Error creating payment:", error);
        throw error;
    }
};

export const getPaymentsService = async (prisma) => {
    try {
        const res = await prisma.payment.findMany();
        return res

    } catch (error) {
        console.error("(paymentsService.js): Error getting payment:", error);

    }
};

export const getPaymentBySaleIdService = async (id, prisma) => {
    try {
        const payments = await prisma.payment.findMany({
            where: {
                saleId: id
            },
            include: {
                user: {
                    select: {
                        userId: true,
                        userFirstName: true,
                        userLastName: true,
                    },
                },
                Sale: {
                    select: {
                        saleId: true,
                        saleNumber: true,
                    },
                }
            }
        });
        return payments || []
    } catch (error) {
        console.error("(paymentsService.js): Error getting payment by saleId:", error);
    }
}

export const getPaymentByDateService = async (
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
        const payments = await prisma.payment.findMany({
            where: {
                createdAt: {
                    gte: start,
                    lte: endInclusive,
                },
            },
        });
        return payments || [];
    } catch (error) {
        console.error("(paymentsService.js): Error getting payment by date:", error);
    }
}

export const sumPaymentsByPaymentMethodsService = async (paymentMethod, prisma) => {
    try {
        const result = await prisma.payment.aggregate({
            where: { paymentMethod: paymentMethod },
            _sum: { paymentAmount: true },
        });
        return result._sum.paymentAmount || 0;
    } catch (error) {
        console.error(`(paymentsService.js): Error getting sum of payments by payment method ${paymentMethod}:`, error);
        throw error;
    }
}

export const getPaymentByCustomerIdService = async (customerId, prisma) => {
    try {
        const payments = await prisma.payment.findMany({
            where: {
                customerId: customerId
            }
        });
        return payments || [];
    } catch (error) {
        console.error(`(paymentsService.js): Error getting payments by customerId ${customerId}:`, error);
        throw error;
    }
}