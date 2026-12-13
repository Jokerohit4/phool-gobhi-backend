// Onboarding pays no reward. The app no longer calls this, but builds already
// installed still do, so the route stays and answers with nothing earned: no
// coins are credited and the response carries amount 0 (the app shows no wheel
// for zero). Unknown steps are still refused.
export const ONBOARDING_COIN_REWARDS = Object.freeze({
  details: 0,
  health_basics: 0,
  medical_docs: 0,
});

export async function claimOnboardingRewardService(userId, step) {
  if (!Object.hasOwn(ONBOARDING_COIN_REWARDS, step)) {
    throw { status: 400, error: 'Unknown onboarding step' };
  }
  return { step, amount: 0, balance: null };
}
