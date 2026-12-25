ALTER TYPE "health"."BiometricMetric" ADD VALUE IF NOT EXISTS 'waist_cm';

ALTER TABLE "health"."HealthProfile" ADD COLUMN "familyDiabetes" TEXT;

CREATE TABLE "health"."CoachNote" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "eventDate" TEXT NOT NULL,
    "reason" TEXT,
    "note" TEXT,
    "createdBy" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CoachNote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CoachNote_userId_eventDate_idx" ON "health"."CoachNote"("userId", "eventDate");
