ALTER TABLE "IntegrationKey" ADD COLUMN "storeOrigin" TEXT, ADD COLUMN "storeVerifiedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "IntegrationKey_active_store" ON "IntegrationKey" ("businessId")
  WHERE "storeOrigin" IS NOT NULL AND "revokedAt" IS NULL;
-- Rollback after disabling the pilot and revoking the new keys:
-- DROP INDEX "IntegrationKey_active_store";
-- ALTER TABLE "IntegrationKey" DROP COLUMN "storeOrigin", DROP COLUMN "storeVerifiedAt";
