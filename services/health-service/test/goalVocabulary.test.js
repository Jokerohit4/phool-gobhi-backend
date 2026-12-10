import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ledgerGoalsFromFitness, fitnessGoalsFromBroughtHere, BROUGHT_HERE_TO_FITNESS, FITNESS_TO_LEDGER,
} from '../utils/goalVocabulary.js';
import { BROUGHT_HERE } from '../services/healthProfile.js';
import { suggestGoalPlan } from '../services/plan/goalPlanPersonalisation.js';

test('fitness goals translate to ledger goals, dropping unmapped ones', () => {
  assert.deepEqual(ledgerGoalsFromFitness(['weight_loss', 'flexibility_yoga', 'weight_loss', 'sports_training']), ['lose_fat', 'endurance']);
  assert.deepEqual(ledgerGoalsFromFitness(null), []);
});

test('brought-here answers translate to fitness goals', () => {
  assert.deepEqual(fitnessGoalsFromBroughtHere(['lose_weight', 'find_a_buddy', 'build_muscle']), ['weight_loss', 'muscle_gain']);
  assert.deepEqual(fitnessGoalsFromBroughtHere(['stay_consistent', 'feel_better']), ['whole_health']);
});

test('every mapped motivation is a real brought-here option', () => {
  for (const key of Object.keys(BROUGHT_HERE_TO_FITNESS)) assert.ok(BROUGHT_HERE.includes(key), key);
  assert.ok(Object.keys(FITNESS_TO_LEDGER).length > 0);
});

test('goal plan falls back to the shared motivation mapping', () => {
  const plan = suggestGoalPlan({ health: { broughtHere: ['lose_weight'] }, today: '2026-12-10' });
  assert.ok(JSON.stringify(plan).includes('weight_loss'));
});
