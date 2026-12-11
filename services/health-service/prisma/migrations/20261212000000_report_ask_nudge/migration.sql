-- Blood-report reminder (2026-12-12).
--
-- Someone who said at sign-up that they have a blood sugar, blood pressure or
-- thyroid concern, and has not added a report, is asked once around day 3 and
-- once around day 14. This value lets the sweep record that in NudgeLog and
-- lets the person switch it off on its own in the reminder settings.
--
-- ALTER TYPE ... ADD VALUE cannot share a transaction with a statement that
-- uses the new value; this file only adds the value.
ALTER TYPE "health"."NudgeType" ADD VALUE IF NOT EXISTS 'report_ask';
