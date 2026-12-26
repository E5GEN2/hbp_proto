-- Client IP whitelist, now applied at the provider.
-- Time of the last list change of a proxy: the sweep leaves a list alone
-- while a client change is in flight.
ALTER TABLE "proxies" ADD COLUMN "whitelistChangedAt" TIMESTAMP(3);

-- Rows saved before this change were "saved, not enforced" and could hold
-- ranges, IPv6 and private addresses. They must not become enforced without
-- the client's action: the table starts empty (production had 0 rows on
-- 2026-12-26). A client adds the addresses again.
DELETE FROM "proxy_whitelist";
