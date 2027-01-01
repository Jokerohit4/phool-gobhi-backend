ALTER TYPE "health"."NudgeType" ADD VALUE IF NOT EXISTS 'first_action_return';
ALTER TABLE "health"."HealthProfile" ADD COLUMN "nextActionReminderAt" TIMESTAMP(3);
