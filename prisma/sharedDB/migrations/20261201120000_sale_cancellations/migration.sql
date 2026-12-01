BEGIN;

ALTER TABLE "Sale"
    ADD COLUMN "saleCancelledAt" TIMESTAMP(3),
    ADD COLUMN "saleCancelledByUserId" TEXT,
    ADD COLUMN "saleCancellationReason" TEXT,
    ADD COLUMN "saleCreditNoteFolio" INTEGER;

ALTER TABLE "Sale" ADD CONSTRAINT "Sale_businessId_saleCancelledByUserId_fkey"
    FOREIGN KEY ("businessId", "saleCancelledByUserId") REFERENCES "User"("businessId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Sale_businessId_saleCreditNoteFolio_key" ON "Sale"("businessId", "saleCreditNoteFolio");
CREATE INDEX "Sale_businessId_saleCancelledAt_idx" ON "Sale"("businessId", "saleCancelledAt");

ALTER TABLE "DailySales"
    ADD COLUMN "dailySalesTotalRefunds" INTEGER,
    ADD COLUMN "dailySalesCancelledCount" INTEGER,
    ADD COLUMN "dailySalesCancelledTotal" INTEGER;

COMMIT;
