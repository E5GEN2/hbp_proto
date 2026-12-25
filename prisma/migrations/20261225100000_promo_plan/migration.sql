-- Promo plan (Trial): a plan whose term is counted in hours.
-- Additive only: existing plans keep promo = false and a NULL termHours.
ALTER TABLE "plans" ADD COLUMN "promo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "plans" ADD COLUMN "termHours" INTEGER;
ALTER TABLE "plans" ADD COLUMN "promoHeadline" TEXT;

-- At most ONE active promo plan (the site banner and the trial checkout read
-- "the" active promo). The application check gives the friendly message; this
-- partial unique index is the backstop against two admin requests at once.
CREATE UNIQUE INDEX "plans_one_active_promo_key" ON "plans"("promo") WHERE "promo" AND "active" AND "deletedAt" IS NULL;
