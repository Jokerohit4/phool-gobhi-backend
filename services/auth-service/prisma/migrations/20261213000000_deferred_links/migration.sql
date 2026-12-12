-- Deferred links (2026-12-13).
--
-- A visitor taps "Download" on a website journey page; the app has no way to
-- know which journey they came from. The website records a short-lived intent
-- (the journey, the phone platform and a salted hash of the visitor's IP, never
-- the IP itself); the app claims it once on first launch. Rows are deleted
-- after 48 hours.
CREATE TABLE IF NOT EXISTS "auth"."DeferredLink" (
    "id" SERIAL NOT NULL,
    "ipHash" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "journey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),

    CONSTRAINT "DeferredLink_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "DeferredLink_ipHash_createdAt_idx" ON "auth"."DeferredLink"("ipHash", "createdAt");
