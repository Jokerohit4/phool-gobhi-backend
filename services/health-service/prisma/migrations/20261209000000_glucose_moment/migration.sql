BEGIN;

-- When a typed glucose reading was taken (fasting, before/after a meal,
-- bedtime). Optional and additive: existing rows keep NULL, no row is rewritten.
CREATE TYPE "health"."GlucoseMoment" AS ENUM ('fasting', 'before_meal', 'after_meal', 'bedtime');

ALTER TABLE "health"."GlucoseReading" ADD COLUMN "moment" "health"."GlucoseMoment";

COMMIT;
