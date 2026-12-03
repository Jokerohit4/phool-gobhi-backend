ALTER TABLE "health"."WellnessMoodCheckIn"
  ADD COLUMN "energy" TEXT,
  ADD COLUMN "energyOnly" BOOLEAN NOT NULL DEFAULT false;
