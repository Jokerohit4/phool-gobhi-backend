import assert from 'node:assert/strict';
import test from 'node:test';

let controller;
let conditions = [];
let existing = null;



test('setup the plan controller with a full profile', async (t) => {
  // Filled in once the real versions can be read without loading the real database.
  const versions = {};
  const one = (value) => ({ findUnique: async () => value, findFirst: async () => value, findMany: async () => [] });
  t.mock.module('../db/prisma.js', {
    exports: { default: {
      goalPlan: { findUnique: async () => existing },
      healthConsent: one(null), coachConsent: one(null), ledgerConsent: one(null),
      exerciseRecord: one(null), nutritionTarget: one(null), healthGoal: one(null),
      prescription: one(null), journeyProgress: one(null), guidanceProfile: one(null),
      dailyActivityMetric: one(null), planItem: one(null),
      healthProfileConsent: { findUnique: async () => ({ policyVersion: versions.profile }) },
      biometricConsent: { findUnique: async () => ({ policyVersion: versions.biometric }) },
      healthProfile: one({ occupation: 'on_feet', dietType: 'vegetarian', allergyStatus: 'none' }),
      personalisationProfile: one({ heightCm: 170 }),
      healthCondition: { findFirst: async () => ({ id: 1 }), findMany: async () => conditions },
      biometricEntry: one({ value: 70 }),
    } },
  });
  t.mock.module('../utils/fetchUserProfile.js', {
    exports: { fetchUserProfileInternal: async () => ({ fitnessGoals: ['weight_loss'], dateOfBirth: '1996-01-01', gender: 'male', trainingLocationPref: 'gym', weeklyFrequencyIntent: 'three_four' }) },
  });
  t.mock.module('../services/ledger/ledgerIntakeService.js', {
    exports: { getSetupState: async () => ({ prefill: { heightCm: 170, age: 30, sex: 'male' } }) },
  });
  versions.biometric = (await import('../services/biometricConsentService.js')).BIOMETRIC_POLICY_VERSION;
  versions.profile = (await import('../services/healthProfileConsentService.js')).HEALTH_PROFILE_POLICY_VERSION;
  const doctor = await import('../services/ledger/doctorPlan.js');
  t.mock.module('../services/ledger/doctorPlan.js', { exports: { ...doctor, activeDoctorPlan: async () => null } });
  controller = await import('../controllers/coachPlanController.js');
});

async function call(handler, req) {
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  await handler({ userId: 42, query: {}, headers: {}, ...req }, res);
  return res;
}

test('a suggestion carries the energy model and a cut based on what it burns', async () => {
  const { body, statusCode } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  assert.equal(statusCode, undefined, JSON.stringify(body));
  const { insights, personalisation } = body;
  assert.equal(personalisation.draft.job, 'feet');
  assert.ok(insights.energy.restKcal > 1000);
  assert.equal(insights.noCut, false);
  assert.ok(personalisation.draft.nutrition.kcal >= insights.energy.floorKcal);
  assert.ok(insights.micros.iron && insights.meals.length);
  assert.equal(insights.starters.gym.exercises.length > 0, true);
});

test('a concern that must not be cut holds the calories and save enforces it', async () => {
  conditions = [{ label: 'breastfeeding' }];
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  assert.equal(body.insights.noCut, true);
  assert.equal(body.insights.status, 'no_cut');
  const suggested = body.personalisation.draft;
  assert.equal(suggested.noCut, true);
  const draft = { ...suggested, title: 'Goal', nutrition: { kcal: 1500, protein: 60, fat: 50 } };
  const refused = await call(controller.previewGoalPlan, { body: { draft } });
  assert.equal(refused.statusCode, 400, JSON.stringify(refused.body));
  assert.match(refused.body.error, /do not cut calories/);
  const fine = await call(controller.previewGoalPlan, { body: { draft: { ...draft, nutrition: suggested.nutrition } } });
  assert.equal(fine.statusCode, undefined, JSON.stringify(fine.body));
});

test('more activity with the same food is still a cut', async () => {
  conditions = [{ label: 'breastfeeding' }];
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const draft = { ...body.personalisation.draft, title: 'Goal' };
  existing = { userId: 42, draft, revision: 1, schedule: [], history: [], completions: {} };
  const same = await call(controller.previewGoalPlan, { body: { draft } });
  assert.doesNotMatch(same.body.error ?? '', /do not cut calories/);
  const more = await call(controller.previewGoalPlan, { body: { draft: { ...draft, walking: true, steps: 20000 } } });
  assert.equal(more.statusCode, 400, JSON.stringify(more.body));
  assert.match(more.body.error, /do not cut calories/);
  existing = null;
});

test('older apps ask for nothing extra', async () => {
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1' } });
  assert.equal(body.insights, undefined);
  assert.equal(body.personalisation.draft.job, undefined);
});
