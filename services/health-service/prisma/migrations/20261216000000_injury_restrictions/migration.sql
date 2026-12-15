-- Injury intake (2026-12-16). Additive: one new table, nothing existing is rewritten.
BEGIN;

CREATE TABLE "health"."InjuryRestriction" (
  "id" SERIAL NOT NULL,
  "userId" INTEGER NOT NULL,
  "bodyPart" TEXT NOT NULL,
  "side" TEXT NOT NULL DEFAULT 'na',
  "condition" TEXT NOT NULL DEFAULT 'pain',
  "level" TEXT NOT NULL DEFAULT 'easy',
  "movements" TEXT[],
  "redFlags" TEXT[],
  "seenDoctor" BOOLEAN NOT NULL DEFAULT false,
  "expectedEndOn" TIMESTAMP(3),
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active',
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InjuryRestriction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InjuryRestriction_userId_status_idx" ON "health"."InjuryRestriction"("userId", "status");

COMMIT;
