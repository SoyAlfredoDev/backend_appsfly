ALTER TYPE "SaleChannel" ADD VALUE IF NOT EXISTS 'WEB';
ALTER TABLE "ProductStock" ADD COLUMN IF NOT EXISTS "webAllocation" INTEGER CHECK ("webAllocation" >= 0);

-- Only the order state changes. Keep tenant isolation and identifiers immutable.
GRANT UPDATE ("result") ON "IntegrationOperation" TO appsfly_runtime;
-- Reverse before rolling back the integration worker:
-- REVOKE UPDATE ("result") ON "IntegrationOperation" FROM appsfly_runtime;
