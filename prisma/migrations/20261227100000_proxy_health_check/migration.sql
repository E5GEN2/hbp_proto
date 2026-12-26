-- Proxy health check: the last result of a test request through the proxy,
-- and per-day counters of the background checks. All additive.
ALTER TABLE "proxies" ADD COLUMN "probeAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "probeOk" BOOLEAN;
ALTER TABLE "proxies" ADD COLUMN "probeMs" INTEGER;
ALTER TABLE "proxies" ADD COLUMN "probeIp" TEXT;
ALTER TABLE "proxies" ADD COLUMN "probeError" TEXT;
ALTER TABLE "proxies" ADD COLUMN "probeOkAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "probeFails" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "proxies" ADD COLUMN "probeAlertedAt" TIMESTAMP(3);

CREATE TABLE "proxy_probe_days" (
    "proxyId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "ok" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "proxy_probe_days_pkey" PRIMARY KEY ("proxyId","day")
);
CREATE INDEX "proxy_probe_days_day_idx" ON "proxy_probe_days"("day");
ALTER TABLE "proxy_probe_days" ADD CONSTRAINT "proxy_probe_days_proxyId_fkey" FOREIGN KEY ("proxyId") REFERENCES "proxies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
