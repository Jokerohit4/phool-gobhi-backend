import assert from 'node:assert/strict';
import test from 'node:test';

let post;
let concern = null;
let consented = true;
let healthAgreed = true;

test('setup', async (t) => {
  let BIOMETRIC;
  let HEALTH;
  const none = async () => null;
  t.mock.module('../db/prisma.js', {
    exports: { default: {
      biometricConsent: { findUnique: async () => (consented ? { policyVersion: BIOMETRIC } : null) },
      healthProfile: { findUnique: none },
      healthProfileConsent: { findUnique: async () => (healthAgreed ? { policyVersion: HEALTH } : null) },
      ledgerConsent: { findUnique: none },
      healthCondition: { findFirst: async () => concern, findMany: async () => (concern ? [{ label: "thyroid", ...concern }] : []) },
      healthGoal: { findUnique: none },
      personalisationProfile: { findUnique: async () => ({ heightCm: 175 }) },
      biometricEntry: { findFirst: async () => ({ value: 86 }), findMany: async () => [{ value: 86 }] },
      doctorPlan: { findFirst: none, findMany: async () => [] },
      nutritionTarget: { findFirst: async () => null, findMany: async () => [] },
    } },
  });
  t.mock.module('../utils/fetchUserProfile.js', {
    exports: { fetchUserProfileInternal: async () => ({
      dateOfBirth: '1996-01-01', gender: 'male', fitnessGoals: ['weight_loss'], weeklyFrequencyIntent: 'three_four',
    }) },
  });
  ({ BIOMETRIC_POLICY_VERSION: BIOMETRIC } = await import('../services/biometricConsentService.js'));
  ({ HEALTH_PROFILE_POLICY_VERSION: HEALTH } = await import('../services/healthProfileConsentService.js'));
  ({ postGoalPlanWeight: post } = await import('../controllers/coachPlanController.js'));
});

async function call(targetWeight) {
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await post({ userId: 42, body: { targetWeight } }, res);
  return res;
}

test('gathers weight, height, age and sex from what is already saved', async () => {
  const { body, code } = await call(75);
  assert.equal(code, undefined, JSON.stringify(body));
  assert.equal(body.status, 'ok', JSON.stringify(body));
  concern = { id: 1 };
  assert.equal((await call(75)).body.status, 'needs_review');
  concern = null;
  // Without consent to read conditions, no pace is promised.
  healthAgreed = false;
  assert.equal((await call(75)).body.status, 'needs_consent');
  healthAgreed = true;
  consented = false;
  assert.equal((await call(75)).body.status, 'needs_details');
  assert.equal((await call('75')).code, 400);
});
