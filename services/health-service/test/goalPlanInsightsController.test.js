import assert from 'node:assert/strict';
import test from 'node:test';

let controller;
let conditions = [];
let existing = null;
let duringWrite = null;
let afterRead = null;
let target = null;
let ledger = null;



test('setup the plan controller with a full profile', async (t) => {
  // Filled in once the real versions can be read without loading the real database.
  const versions = {};
  const one = (value) => ({ findUnique: async () => value, findFirst: async () => value, findMany: async () => [] });
  t.mock.module('../db/prisma.js', {
    exports: { default: {
      goalPlan: { findUnique: async () => { const row = existing; afterRead?.(); afterRead = null; return row; }, updateMany: async ({ where, data }) => {
        duringWrite?.();
        duringWrite = null;
        if (where.updatedAt !== undefined && where.updatedAt !== existing.updatedAt) return { count: 0 };
        const revision = data.revision ? existing.revision + data.revision.increment : existing.revision;
        existing = { ...existing, ...data, revision };
        return { count: 1 };
      } },
      healthConsent: one(null), coachConsent: one(null), ledgerConsent: { findUnique: async () => ledger },
      exerciseRecord: one(null), nutritionTarget: { findUnique: async () => target, findFirst: async () => target, findMany: async () => [] }, healthGoal: one(null),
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
  existing = { userId: 42, draft, revision: 1, startDate: '2026-12-31', schedule: [], history: [], completions: {} };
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

test('a saved formula target does not stand in for the no-cut check', async () => {
  conditions = [{ label: 'breastfeeding' }];
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const draft = { ...body.personalisation.draft, title: 'Goal' };
  ledger = { userId: 42, scopes: ['nutrition'], grantedAt: new Date(), scopeVersions: { nutrition: '2026-09-27' } };
  target = { kcal: 1500, proteinG: 60, fatG: 50, carbsG: 200, goals: [], effectiveFrom: '2026-01-01' };
  const refused = await call(controller.previewGoalPlan, {
    body: { draft: { ...draft, nutrition: { kcal: 1500, protein: 60, fat: 50 } } },
  });
  assert.equal(refused.statusCode, 400, JSON.stringify(refused.body));
  assert.match(refused.body.error, /do not cut calories/);
  ledger = null;
  target = null;
});

test('when no model answers, the hold is enforced and waits for a review', async (t) => {
  conditions = [{ label: 'thyroid' }];
  const env = { ...process.env };
  Object.assign(process.env, { GOAL_PLAN_AI: 'on', ASSISTANT_PROVIDER_BASE_URL: 'http://model.test', ASSISTANT_PROVIDER_API_KEY: 'k', ASSISTANT_PROVIDER_MODEL: 'm' });
  t.after(() => { process.env = env; existing = null; });
  let up = false;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: up, status: up ? 200 : 503, json: async () => ({ choices: [{ message: { content: JSON.stringify({
    kcal: 2000, proteinG: 90, fatG: 60, reason: 'ok', noCut: false,
    workouts: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, title: 'Walk', minutes: 20, exercises: [{ name: `Squat ${weekday}`, sets: 2, reps: 8 }] })),
  }) } }] }) }));
  const open = () => call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const { body } = await open();
  const draft = { ...body.personalisation.draft, title: 'Goal' };
  assert.equal(draft.holdPending, true, JSON.stringify(body.insights));
  assert.equal(draft.noCut, undefined);
  assert.equal(body.insights.status, 'unavailable');
  const low = { ...draft, nutrition: { kcal: 1500, protein: 60, fat: 50 } };
  const refused = await call(controller.previewGoalPlan, { body: { draft: low } });
  assert.equal(refused.statusCode, 400, JSON.stringify(refused.body));

  existing = { userId: 42, draft, revision: 1, startDate: '2026-12-31', schedule: [{ date: '2026-12-31', tasks: [] }], history: [], completions: {} };
  const stillDown = await open();
  assert.equal(stillDown.body.insights.noCut, true, JSON.stringify(stillDown.body));
  const stripped = { ...low };
  delete stripped.holdPending;
  assert.equal((await call(controller.previewGoalPlan, { body: { draft: stripped } })).statusCode, 400);

  up = true;
  const reviewed = await open();
  assert.equal(reviewed.body.insights.noCut, false, JSON.stringify(reviewed.body));
  assert.equal(existing.draft.holdPending, undefined);
  assert.equal(reviewed.body.plan.draft.holdPending, undefined);
  // An editor opened before the review still carries the flag.
  const stale = await call(controller.previewGoalPlan, { body: { draft: { ...draft, title: 'Renamed' } } });
  assert.equal(stale.statusCode, undefined, JSON.stringify(stale.body));
  assert.equal(stale.body.plan.draft.holdPending, undefined);
});

test('a review that lands during a save is not undone by it', async () => {
  conditions = [{ label: 'thyroid' }];
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const draft = { ...body.personalisation.draft, title: 'Goal' };
  delete draft.noCut;
  const held = { ...draft, holdPending: true };
  existing = { userId: 42, draft: held, revision: 1, updatedAt: 1, startDate: '2026-12-31', schedule: [{ date: '2026-12-31', tasks: [] }], history: [], completions: {} };
  duringWrite = () => {
    const { holdPending, ...lifted } = existing.draft;
    existing = { ...existing, draft: lifted, updatedAt: 2 };
  };
  const saved = await call(controller.putGoalPlan, { body: { draft: { ...held, title: 'Renamed' }, revision: 1 } });
  assert.equal(saved.statusCode, undefined, JSON.stringify(saved.body));
  assert.equal(existing.draft.title, 'Renamed');
  assert.equal(existing.draft.holdPending, undefined);
  existing = null;
});

test('a review that lands between the check and the write is not undone either', async () => {
  conditions = [{ label: 'thyroid' }];
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const draft = { ...body.personalisation.draft, title: 'Goal' };
  delete draft.noCut;
  const held = { ...draft, holdPending: true };
  existing = { userId: 42, draft: held, revision: 1, updatedAt: 1, startDate: '2026-12-31', schedule: [{ date: '2026-12-31', tasks: [] }], history: [], completions: {} };
  afterRead = () => {
    const { holdPending, ...lifted } = existing.draft;
    existing = { ...existing, draft: lifted, updatedAt: 2 };
  };
  const saved = await call(controller.putGoalPlan, { body: { draft: { ...held, title: 'Renamed' }, revision: 1 } });
  assert.equal(saved.statusCode, undefined, JSON.stringify(saved.body));
  assert.equal(existing.draft.title, 'Renamed');
  assert.equal(existing.draft.holdPending, undefined);
  existing = null;
});

test('a new week is written for a chosen place, and junk is refused', async () => {
  existing = null;
  const bad = await call(controller.postGoalPlanWorkouts, { body: { place: 'moon', days: 3 } });
  assert.equal(bad.statusCode, 400);
  const { body } = await call(controller.getGoalPlan, { query: { suggest: '1', insights: '1' } });
  const written = await call(controller.postGoalPlanWorkouts, { body: { draft: { ...body.personalisation.draft, title: 'Goal' }, place: 'home', days: 4 } });
  assert.equal(written.statusCode, undefined, JSON.stringify(written.body));
  assert.ok(written.body.workouts === null || written.body.workouts.length === 4);
});
