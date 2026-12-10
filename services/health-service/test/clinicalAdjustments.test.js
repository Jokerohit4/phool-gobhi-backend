import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTargets } from '../services/ledger/targetEngine.js';
import {
  clinicalRulesEnabled, loadClinicalContext, shapeMacros, deficitCapKcal, CLINICAL_PROVISIONAL,
} from '../services/ledger/clinicalAdjustments.js';

const body = { weightKg: 90, heightCm: 170, age: 45, sex: 'male', activity: 'light', hasWorkoutToday: false };

test('rules are off unless explicitly switched on', () => {
  assert.equal(clinicalRulesEnabled({}), false);
  assert.equal(clinicalRulesEnabled({ CLINICAL_NUTRITION_RULES: 'on' }), true);
});

test('no clinical context leaves targets exactly as before', () => {
  const plain = computeTargets(['lose_fat'], body);
  const same = computeTargets(['lose_fat'], body, null);
  assert.deepEqual(plain.targets, same.targets);
  assert.equal(plain.inputs.clinical, undefined);
});

test('a stated condition caps carbs by energy share and records it', () => {
  const plain = computeTargets(['general_health'], body);
  const shaped = computeTargets(['general_health'], body, { conditionType: 'diabetes', onMedication: false });
  const cap = Math.floor((shaped.targets.kcal * CLINICAL_PROVISIONAL.maxCarbFraction.diabetes) / 4);
  assert.ok(plain.targets.carbsG > cap, 'fixture should exceed the cap');
  assert.equal(shaped.targets.carbsG, cap);
  assert.ok(shaped.targets.fatG > plain.targets.fatG);
  assert.equal(shaped.targets.kcal, plain.targets.kcal);
  assert.ok(shaped.inputs.clinical.applied.includes('carbs_capped'));
  assert.equal(shaped.inputs.clinical.onMedication, false);
});

test('medicines shrink a deficit, never grow one, and are never named', () => {
  const plain = computeTargets(['lose_fat'], body);
  const med = computeTargets(['lose_fat'], body, { conditionType: 'prediabetes', onMedication: true });
  const noMed = computeTargets(['lose_fat'], body, { conditionType: 'prediabetes', onMedication: false });
  assert.ok(med.targets.kcal > plain.targets.kcal);
  assert.equal(med.inputs.goalAdjustmentKcal, -250);
  assert.ok(med.inputs.clinical.applied.includes('deficit_capped'));
  assert.equal(noMed.inputs.goalAdjustmentKcal, plain.inputs.goalAdjustmentKcal);
  assert.doesNotMatch(JSON.stringify(med.inputs.clinical), /metformin|insulin|dose/i);
});

test('a surplus goal is untouched by the deficit cap', () => {
  assert.equal(deficitCapKcal({ conditionType: 'diabetes', onMedication: true }), 250);
  const gain = computeTargets(['build_muscle'], body, { conditionType: 'diabetes', onMedication: true });
  assert.ok(gain.inputs.goalAdjustmentKcal > 0);
});

test('fibre is raised to the floor, other conditions change nothing', () => {
  const r = shapeMacros({ kcal: 1500, proteinG: 100, carbsG: 150, fatG: 50, fibreG: 15 }, { conditionType: 'diabetes' });
  assert.equal(r.macros.fibreG, 25);
  const none = shapeMacros({ kcal: 1500, proteinG: 100, carbsG: 300, fatG: 50, fibreG: 15 }, { conditionType: 'asthma' });
  assert.deepEqual(none.applied, []);
});

test('loading context needs the flag, a stated condition, and degrades to null', async () => {
  const prisma = {
    guidanceProfile: { findUnique: async () => ({ hasCondition: true, conditionType: 'diabetes' }) },
    healthProfile: { findUnique: async () => ({ medicationsStatus: 'has' }) },
  };
  assert.equal(await loadClinicalContext({ prisma, userId: 1, env: {} }), null);
  assert.deepEqual(await loadClinicalContext({ prisma, userId: 1, env: { CLINICAL_NUTRITION_RULES: 'on' } }),
    { conditionType: 'diabetes', onMedication: true });
  const broken = { guidanceProfile: { findUnique: async () => { throw new Error('db'); } } };
  assert.equal(await loadClinicalContext({ prisma: broken, userId: 1, env: { CLINICAL_NUTRITION_RULES: 'on' } }), null);
  const no = { guidanceProfile: { findUnique: async () => ({ hasCondition: false }) } };
  assert.equal(await loadClinicalContext({ prisma: no, userId: 1, env: { CLINICAL_NUTRITION_RULES: 'on' } }), null);
});
