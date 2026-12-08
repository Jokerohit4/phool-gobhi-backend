BEGIN;

-- Automatic glucose readings (CGM / glucometer data synced from Health Connect
-- or HealthKit, plus typed readings). A separate table from BiometricEntry,
-- which is one value per metric per day. Additive only; no existing row or
-- table is touched.
CREATE TABLE "health"."GlucoseReading" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "measuredAt" TIMESTAMPTZ(6) NOT NULL,
    "valueMgDl" DECIMAL(6,1) NOT NULL,
    "source" "health"."BiometricSource" NOT NULL,
    "externalId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GlucoseReading_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GlucoseReading_value_check" CHECK ("valueMgDl" >= 20 AND "valueMgDl" <= 600)
);

-- A platform record id is unique per user + source (NULL ids never collide).
CREATE UNIQUE INDEX "GlucoseReading_userId_source_externalId_key"
  ON "health"."GlucoseReading"("userId", "source", "externalId");

-- A reading with no platform id is unique per user + source + instant. Partial,
-- so two different platform records at the same instant are both kept.
CREATE UNIQUE INDEX "GlucoseReading_userId_source_measuredAt_noid_key"
  ON "health"."GlucoseReading"("userId", "source", "measuredAt")
  WHERE "externalId" IS NULL;

CREATE INDEX "GlucoseReading_userId_measuredAt_idx"
  ON "health"."GlucoseReading"("userId", "measuredAt");

COMMIT;
