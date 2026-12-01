BEGIN;

ALTER TABLE "Sale"
    ADD COLUMN "saleCancelledAt" TIMESTAMP(3),
    ADD COLUMN "saleCancelledByUserId" TEXT,
    ADD COLUMN "saleCancellationReason" TEXT,
    ADD COLUMN "saleCreditNoteFolio" INTEGER;

ALTER TABLE "Sale" ADD CONSTRAINT "Sale_saleCancelledByUserId_fkey"
    FOREIGN KEY ("saleCancelledByUserId") REFERENCES "User"("userId") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Sale_saleCreditNoteFolio_key" ON "Sale"("saleCreditNoteFolio");
CREATE INDEX "Sale_saleCancelledAt_idx" ON "Sale"("saleCancelledAt");

ALTER TABLE "DailySales"
    ADD COLUMN "dailySalesTotalRefunds" INTEGER,
    ADD COLUMN "dailySalesCancelledCount" INTEGER,
    ADD COLUMN "dailySalesCancelledTotal" INTEGER;

COMMIT;
