-- Part-paid deposit (audit 2026-12 MON-01): when an admin confirms a balance
-- deposit for LESS than was invoiced ("Amount received" on Mark paid), the
-- payment's gross / net become the amount really received and credited.
-- invoicedAmount keeps the original invoice figure on the row:
--   · the admin payment page shows "invoiced $100, received $30";
--   · it is the durable marker the crypto reconciler uses to notice the
--     REMAINDER arriving later on the same NOWPayments address (the address
--     stays payable ~7 days) and to alert an admin, instead of dropping it.
-- NULL = the payment was not confirmed as a part payment (every existing row).
--
-- npPaidSeen is the watch's baseline: NOWPayments' actually_paid (crypto
-- units) that is already accounted for on such a row. The reconciler sets it
-- on its first poll and alerts whenever a later poll shows a larger figure.
-- It compares AMOUNTS, so it also catches money that arrives on a charge
-- NOWPayments has expired, or a second transfer that is still short. NULL =
-- not polled yet.
--
-- Additive only: two nullable columns, no backfill. Safe for
-- `prisma migrate deploy` on live data.

ALTER TABLE "payments" ADD COLUMN "invoicedAmount" DECIMAL(10,2);
ALTER TABLE "payments" ADD COLUMN "npPaidSeen" DECIMAL(36,18);
