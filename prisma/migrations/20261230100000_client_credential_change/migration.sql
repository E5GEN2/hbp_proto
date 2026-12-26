-- A client's own password / rotation-link change is running on this proxy
-- since this time (lib/proxy-credentials.ts). Cleared when the change ends.
ALTER TABLE "proxies" ADD COLUMN "credentialChangeAt" TIMESTAMP(3);
