BEGIN;

-- Free sugars per 100 g (WHO definition), when known. NULL means "unknown", never zero: the
-- catalogue was seeded without it, and a missing value must not read as a
-- sugar-free food. Additive; no existing row is rewritten.
ALTER TABLE "health"."FoodItem" ADD COLUMN "sugarG" DECIMAL(8,2);

-- Daily sugar limit in grams. NULL for everyone without a stated condition.
ALTER TABLE "health"."NutritionTarget" ADD COLUMN "sugarG" INTEGER;

COMMIT;
