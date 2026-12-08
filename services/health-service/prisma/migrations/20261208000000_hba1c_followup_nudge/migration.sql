-- HbA1c follow-up reminder (2026-12-08).
--
-- The website promises that around Day 90 the person adds a follow-up HbA1c
-- and sees it next to their Day 0 result. This value lets the nudge sweep
-- record that reminder in NudgeLog (sent at most once per 60 days) and lets
-- the person switch it off on its own in the reminder settings.
--
-- ALTER TYPE ... ADD VALUE cannot share a transaction with a statement that
-- uses the new value; this file only adds the value.
ALTER TYPE "health"."NudgeType" ADD VALUE IF NOT EXISTS 'hba1c_followup';
