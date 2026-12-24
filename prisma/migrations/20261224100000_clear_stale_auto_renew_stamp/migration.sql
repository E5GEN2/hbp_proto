-- One-off data fix. "autoRenewLastAttemptAt" marks a failed auto-renew attempt
-- of the CURRENT term: the sweep reads it only for orders past their end date
-- (retry cadence, and "send the failure notice on the first failure only").
-- Until now only auto-renew itself cleared it; an order that failed auto-renew
-- and was then renewed by hand, by crypto or by an admin kept the old stamp,
-- so the first failed auto-renew of its next term sent no notice.
-- Every renewal writer now clears the stamp. This clears the ones left behind.
-- An order whose end date is in the future has no failed attempt in its term.
UPDATE "orders"
SET "autoRenewLastAttemptAt" = NULL
WHERE "autoRenewLastAttemptAt" IS NOT NULL
  AND "expiresAt" > NOW();
