-- "Data 30D": traffic per proxy and day, read from the provider. All additive.
ALTER TABLE "proxies" ADD COLUMN "trafficSyncedAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "trafficBackfilledAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "trafficTriedAt" TIMESTAMP(3);
ALTER TABLE "proxies" ADD COLUMN "trafficError" TEXT;
ALTER TABLE "proxies" ADD COLUMN "trafficDeviceId" TEXT;

CREATE TABLE "proxy_traffic_days" (
    "proxyId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "bytesIn" BIGINT NOT NULL DEFAULT 0,
    "bytesOut" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "proxy_traffic_days_pkey" PRIMARY KEY ("proxyId","day")
);
CREATE INDEX "proxy_traffic_days_day_idx" ON "proxy_traffic_days"("day");
ALTER TABLE "proxy_traffic_days" ADD CONSTRAINT "proxy_traffic_days_proxyId_fkey" FOREIGN KEY ("proxyId") REFERENCES "proxies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
