// Kept apart from coachConsentService so callers that are handed their own
// database client (the plan builders, which tests mock) can use it without
// importing the real one.

// Must equal coachConsentService's COACH_POLICY_VERSION; a test asserts it.
export const DEFAULT_POLICY_VERSION = '2026-10-11';

/// Test and dev environments only: a user who has never been asked gets the
/// `basic` scope recorded as granted, so the coach works without the consent
/// screen. It is off unless COACH_BASIC_DEFAULT_ON=true AND the service is not
/// running as production, because consent in production has to be an act by
/// the user, against copy they were shown. Only "never asked" is defaulted: a
/// row that exists, even a revoked one, is the user's own decision and is left
/// alone.
export function defaultBasicConsentEnabled(env = process.env) {
  return env.COACH_BASIC_DEFAULT_ON === 'true' && env.NODE_ENV !== 'production';
}

export async function ensureDefaultBasicConsentWith(client, userId, env = process.env) {
  if (!defaultBasicConsentEnabled(env)) return false;
  if (await client.coachConsent.findUnique({ where: { userId } })) return false;
  const now = new Date();
  try {
    await client.coachConsent.create({
      data: { userId, scopes: ['basic'], policyVersions: { ['basic']: DEFAULT_POLICY_VERSION }, grantedAt: now },
    });
    return true;
  } catch (err) {
    // A concurrent request created the row first: that is the same outcome.
    if (err?.code === 'P2002') return false;
    throw err;
  }
}
