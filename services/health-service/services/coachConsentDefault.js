// Kept apart from coachConsentService so callers that are handed their own
// database client (the plan builders, which tests mock) can use it without
// importing the real one.

// What the stored policy version says for a consent that was DEFAULTED rather
// than given. It deliberately does not claim the user saw the consent copy
// (COACH_POLICY_VERSION): the record must say how the scope came to be on, so
// an audit or an export never mistakes a default for an agreement.
export const DEFAULT_POLICY_VERSION = 'default';

/// The `basic` coach scope is recorded as ON for a user who has never been
/// asked, so the coach works without the consent screen. Enabled per
/// environment by COACH_BASIC_DEFAULT_ON=true in the deploy manifest. Only
/// "never asked" is defaulted: a row that exists, even a revoked one, is the
/// user's own decision and is left alone, and they can withdraw it any time
/// from the same settings as any granted consent.
export function defaultBasicConsentEnabled(env = process.env) {
  return env.COACH_BASIC_DEFAULT_ON === 'true';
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
