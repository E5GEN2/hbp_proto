-- First-party behaviour tracking (admin → Analytics). Additive only: one new
-- table, nothing existing is touched. Rows are purged after 180 days by the
-- lifecycle sweep (src/lib/sweep.ts step 7).
CREATE TABLE "track_events" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "name" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT,
    "path" TEXT NOT NULL,
    "referrer" TEXT,
    "src" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "device" TEXT,
    "country" TEXT,
    "props" JSONB,

    CONSTRAINT "track_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "track_events_createdAt_idx" ON "track_events"("createdAt");
CREATE INDEX "track_events_name_createdAt_idx" ON "track_events"("name", "createdAt");
CREATE INDEX "track_events_visitorId_createdAt_idx" ON "track_events"("visitorId", "createdAt");
CREATE INDEX "track_events_userId_createdAt_idx" ON "track_events"("userId", "createdAt");
