import assert from 'node:assert/strict';
import test from 'node:test';
import { weightPlan } from '../services/plan/goalPlanWeight.js';
import { normalizeGoalDraft } from '../services/plan/goalPlanService.js';

const person = { weightKg: 86, heightCm: 175, age: 30, sex: 'male', activity: 'light', today: '2026-12-27' };
const plan = (extra) => weightPlan({ ...person, targetWeightKg: 75, ...extra });

test('a safe target gives a deficit, more movement and a realistic date', () => {
  const result = plan();
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.boost, { steps: 1000, walkMinutes: 5 });
  assert.ok(result.weeklyLossKg > 0 && result.weeklyLossKg <= 0.75);
  assert.ok(result.reachBy > '2027-05-01', result.reachBy);
  assert.ok(result.nutrition.kcal >= 1500);
  const floored = plan({ minKcal: result.nutrition.kcal + 100 });
  assert.equal(floored.nutrition.kcal, result.nutrition.kcal + 100);
  assert.ok(floored.weeklyLossKg < result.weeklyLossKg);
});

test('no automatic deficit where it could harm or cannot be worked out', () => {
  assert.equal(plan({ hasConcern: true }).status, 'needs_review');
  assert.equal(plan({ age: 16 }).status, 'needs_review');
  assert.equal(plan({ targetWeightKg: 50 }).status, 'underweight');
  assert.equal(plan({ targetWeightKg: 90 }).status, 'not_losing');
  assert.equal(plan({ weightKg: null }).status, 'needs_details');
  assert.equal(plan({ sex: null }).status, 'needs_details');
  assert.equal(plan({ hasDoctorCalories: true }).status, 'doctor_plan');
  for (const status of [plan({ hasConcern: true })]) assert.equal(status.nutrition, undefined);
});

test('a saved weight plan remembers how much it added', () => {
  const draft = {
    type: 'weight', title: 'Weight', days: 10, steps: 6000, walkMinutes: 25, waterMl: 2000,
    sleepMinutes: 420, walkDays: [1], workouts: [], targetWeight: 75,
    weightBoost: { steps: 1000, walkMinutes: 5, extra: 1 },
  };
  assert.deepEqual(normalizeGoalDraft(draft).weightBoost, { steps: 1000, walkMinutes: 5 });
  assert.equal(normalizeGoalDraft({ ...draft, type: 'routine' }).weightBoost, undefined);
  const before = { kcal: 2400, protein: 130, fat: 70 };
  const withCalories = (value) => normalizeGoalDraft({
    ...draft, weightBoost: { steps: 0, walkMinutes: 0, before: value },
  }).weightBoost.before;
  assert.deepEqual(withCalories(before), before);
  assert.equal(withCalories(null), null);
  assert.throws(() => normalizeGoalDraft({ ...draft, weightBoost: { steps: 9000, walkMinutes: 5 } }));
});

test('a plan already shaped around the person gets a pace, not a refusal', () => {
  const nutrition = { kcal: 1900, protein: 90, fat: 55 };
  const answer = plan({ maintenanceKcal: 2300, plannedNutrition: nutrition });
  assert.equal(answer.status, 'ok');
  assert.deepEqual(answer.nutrition, nutrition);
  assert.equal(answer.boost.steps, 0);
  assert.equal(plan({ maintenanceKcal: 1900, plannedNutrition: nutrition }).status, 'no_safe_deficit');
});
