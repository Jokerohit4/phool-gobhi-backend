-- Reports and X-rays attached to an injury (2026-12-16). Additive: one nullable column.
BEGIN;

ALTER TABLE "health"."MedicalDocument" ADD COLUMN "injuryId" INTEGER;

CREATE INDEX "MedicalDocument_injuryId_idx" ON "health"."MedicalDocument"("injuryId");

ALTER TABLE "health"."MedicalDocument"
  ADD CONSTRAINT "MedicalDocument_injuryId_fkey"
  FOREIGN KEY ("injuryId") REFERENCES "health"."InjuryRestriction"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
