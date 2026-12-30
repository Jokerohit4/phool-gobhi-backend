import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateNutrition } from '../services/plan/goalPlanWeight.js';
import { suggestGoalPlan } from '../services/plan/goalPlanPersonalisation.js';

const adult = { weightKg: 80, heightCm: 175, age: 30, sex: 'male', activity: 'light' };
const profile = { workoutIntent: 'workout', fitnessGoals: ['weight_loss'], dateOfBirth: '1996-01-01' };
const today = '2026-12-28';

test('an adult with full details gets food targets, lower when losing weight', () => {
  const lose = estimateNutrition('weight', adult);
  const keep = estimateNutrition('routine', adult);
  assert.ok(lose.kcal < keep.kcal);
  assert.ok(lose.protein > 0 && lose.fat > 0);
});

test('no estimate without the details or for under-18s', () => {
  assert.equal(estimateNutrition('weight', { ...adult, heightCm: null }), null);
  assert.equal(estimateNutrition('weight', { ...adult, age: 17 }), null);
  assert.equal(estimateNutrition('weight', { ...adult, weightKg: NaN }), null);
});

test('the suggestion uses the estimate only when nothing is saved', () => {
  const estimate = (type) => estimateNutrition(type, adult);
  const filled = suggestGoalPlan({ profile, today, estimate });
  assert.ok(filled.draft.nutrition.kcal >= 1200);
  assert.equal(filled.context.nutritionEstimated, true);
  const saved = { kcal: 2000, protein: 90, fat: 60 };
  const kept = suggestGoalPlan({ profile, today, estimate, seed: { nutrition: saved } });
  assert.deepEqual(kept.draft.nutrition, saved);
  assert.equal(kept.context.nutritionEstimated, undefined);
});

test('someone who needs care gets numbers without a calorie cut, marked for review', () => {
  const estimate = (type) => estimateNutrition(type, adult);
  for (const extra of [{ sensitive: { hasIssue: true } }, { quitReason: 'injury' }]) {
    const plan = suggestGoalPlan({ profile, today, estimate, ...extra });
    assert.equal(plan.draft.nutrition.kcal, estimateNutrition('routine', adult).kcal);
    assert.equal(plan.context.nutritionForReview, true);
  }
});

test('without the details an adult gets the general reference', () => {
  const plan = suggestGoalPlan({ profile, today });
  assert.deepEqual(plan.draft.nutrition, { kcal: 2000, protein: 60, fat: 65 });
  assert.equal(plan.context.nutritionGeneral, true);
});

test('no food numbers of ours for under-18s or over a doctor\'s target', () => {
  const young = { ...profile, dateOfBirth: '2012-01-01' };
  assert.equal(suggestGoalPlan({ profile: young, today }).draft.nutrition, null);
  assert.equal(suggestGoalPlan({ profile, today, doctorSetsFood: true }).draft.nutrition, null);
});
