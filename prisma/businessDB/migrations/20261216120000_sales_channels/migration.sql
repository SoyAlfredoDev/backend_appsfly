ALTER TYPE "SaleChannel" ADD VALUE IF NOT EXISTS 'WEB';
ALTER TABLE "ProductStock" ADD COLUMN IF NOT EXISTS "webAllocation" INTEGER CHECK ("webAllocation" >= 0);
