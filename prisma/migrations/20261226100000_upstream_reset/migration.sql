-- Credential reset at the upstream provider when a rental ends.
-- All additive; every existing row keeps its behaviour (pending = false).
ALTER TABLE "proxies" ADD COLUMN "upstreamResetPending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetReturn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetStep" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetSince" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "upstreamResetClaimedAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "upstreamResetError" TEXT;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetManual" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "proxies" ADD COLUMN "upstreamResetPwHash" TEXT;
ALTER TABLE "proxies" ADD COLUMN "upstreamDeviceId" TEXT;
CREATE INDEX "proxies_upstreamResetPending_idx" ON "proxies"("upstreamResetPending") WHERE "upstreamResetPending";
