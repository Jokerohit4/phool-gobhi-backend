import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTargets } from '../services/ledger/targetEngine.js';
import {
  loadClinicalContext, shapeMacros, deficitCapKcal, CLINICAL_PROVISIONAL,
} from '../services/ledger/clinicalAdjustments.js';

const body = { weightKg: 90, heightCm: 170, age: 45, sex: 'male', activity: 'light', hasWorkoutToday: false };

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

test('loading context needs a stated condition, and degrades to null', async () => {
  const prisma = {
    guidanceProfile: { findUnique: async () => ({ hasCondition: true, conditionType: 'diabetes' }) },
    healthProfile: { findUnique: async () => ({ medicationsStatus: 'has' }) },
  };
  assert.deepEqual(await loadClinicalContext({ prisma, userId: 1 }),
    { conditionType: 'diabetes', onMedication: true });
  const broken = { guidanceProfile: { findUnique: async () => { throw new Error('db'); } } };
  assert.equal(await loadClinicalContext({ prisma: broken, userId: 1 }), null);
  const no = { guidanceProfile: { findUnique: async () => ({ hasCondition: false }) } };
  assert.equal(await loadClinicalContext({ prisma: no, userId: 1 }), null);
});

import { sugarLimitG } from '../services/ledger/clinicalAdjustments.js';
import { computeMisses, computeEarns } from '../services/ledger/scoreEngine.js';
import { normaliseFoodEstimate } from '../services/ledger/foodPhotoCatalogue.js';
import { computePortion } from '../services/ledger/nutritionService.js';

test('a sugar limit exists only for a stated condition, with a floor', () => {
  assert.equal(sugarLimitG(2000, null), null);
  assert.equal(sugarLimitG(2000, { conditionType: 'diabetes' }), 50);
  assert.equal(sugarLimitG(1000, { conditionType: 'prediabetes' }), 25);
  const t = computeTargets(['general_health'], body, { conditionType: 'diabetes', onMedication: false });
  assert.equal(t.targets.sugarG, sugarLimitG(t.targets.kcal, { conditionType: 'diabetes' }));
  assert.ok(t.inputs.clinical.applied.includes('sugar_limit'));
  assert.equal(computeTargets(['general_health'], body).targets.sugarG, null);
});

const sugarTargets = { kcal: 2000, proteinG: 100, sugarG: 50, micros: {} };
const day = (over) => ({ hasAnyFood: true, mealSlotsCovered: 3, kcal: 2000, proteinG: 100, sugarUnknownLogs: 0, ...over });

test('going over the sugar limit costs points, only when a limit exists', () => {
  const over = computeMisses({ unlockedLayerKeys: null, targets: sugarTargets, totals: day({ sugarG: 70 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(over.some((l) => l.key === 'sugar_over_limit' && l.points < 0));
  const under = computeMisses({ unlockedLayerKeys: null, targets: sugarTargets, totals: day({ sugarG: 30 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(!under.some((l) => l.key === 'sugar_over_limit'));
  const noLimit = computeMisses({ unlockedLayerKeys: null, targets: { ...sugarTargets, sugarG: null }, totals: day({ sugarG: 500 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(!noLimit.some((l) => l.key === 'sugar_over_limit'));
});

test('staying within the limit earns only when every food has sugar data', () => {
  const known = computeEarns({ targets: sugarTargets, totals: day({ sugarG: 30 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(known.some((l) => l.key === 'sugar_within_limit' && l.points > 0));
  const partial = computeEarns({ targets: sugarTargets, totals: day({ sugarG: 0, sugarUnknownLogs: 2 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(!partial.some((l) => l.key === 'sugar_within_limit'));
  const over = computeEarns({ targets: sugarTargets, totals: day({ sugarG: 70 }), planItems: [], localDate: '2026-12-10' });
  assert.ok(!over.some((l) => l.key === 'sugar_within_limit'));
});

test('unknown sugar stays null in a portion, known sugar scales', () => {
  const food = { kcal: 100, proteinG: 1, carbsG: 20, fatG: 1, fibreG: 1 };
  assert.equal(computePortion(food, 200).sugarG, null);
  assert.equal(computePortion({ ...food, sugarG: 12 }, 50).sugarG, 6);
});

test('a photo estimate keeps sugar only when plausible, else null', () => {
  const base = { kcal: 200, proteinG: 5, carbsG: 30, fatG: 5, fibreG: 2, servings: [{ label: 'bowl', grams: 150 }] };
  assert.equal(normaliseFoodEstimate({ ...base, sugarG: 8 }).sugarG, 8);
  assert.equal(normaliseFoodEstimate({ ...base, sugarG: 40 }).sugarG, null);
  assert.equal(normaliseFoodEstimate(base).sugarG, null);
});
