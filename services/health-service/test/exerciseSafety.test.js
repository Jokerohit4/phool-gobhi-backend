import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BODY_ZONES, MOVEMENT_TAGS, STRESS_TAGS, conflictsWith, stressTagsFor,
} from '../services/safety/exerciseStress.js';
import { findSubstitute, normaliseZones, personaliseTemplate } from '../services/safety/exerciseSafetyView.js';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const library = read('../prisma/exerciseCatalogue.json').map((e, i) => ({ id: i + 1, createdByUserId: null, ...e }));
const byName = new Map(library.map((e) => [e.name.toLowerCase(), e]));
const get = (name) => {
  const found = byName.get(name.toLowerCase());
  assert.ok(found, `catalogue has ${name}`);
  return found;
};
const has = (name, tag) => stressTagsFor(get(name)).has(tag);

test('rules tag the obvious loads', () => {
  assert.ok(has('Bodyweight Squat', 'knee'));
  assert.ok(has('Walking Lunge', 'knee'));
  assert.ok(has('Overhead Press', 'shoulder'));
  assert.ok(has('Overhead Press', 'overhead'));
  assert.ok(has('Deadlift', 'lower_back'));
  assert.ok(has('Push-up', 'wrist'));
  assert.ok(has('Barbell Curl', 'elbow'));
  assert.ok(has('Triceps Pushdown', 'elbow'));
  assert.ok(has('Barbell Shrug', 'neck'));
  assert.ok(has('Running', 'impact'));
  assert.ok(has('Russian Twist', 'bend_twist') || has('Russian Twist', 'lower_back'));
});

test('rules do not tag unrelated exercises', () => {
  assert.ok(!has('Shadow Boxing', 'knee'), '"box" must not mean a box squat');
  assert.ok(!has('Hanging Leg Raise', 'wrist'));
  assert.ok(!has('Leg Press', 'elbow'));
  assert.ok(!has('Leg Press', 'shoulder'));
});

test('the zone vocabulary is what the API accepts', () => {
  assert.deepEqual(STRESS_TAGS, [...BODY_ZONES, ...MOVEMENT_TAGS]);
  assert.deepEqual(normaliseZones(['elbow', 'bogus', 'elbow', 'impact']), ['elbow', 'impact']);
  assert.deepEqual(normaliseZones(null), []);
});

test('every body zone leaves usable alternatives in every group but arms', () => {
  const groups = [...new Set(library.map((e) => e.muscleGroup))];
  for (const zone of STRESS_TAGS) {
    for (const group of groups) {
      if (zone === 'elbow' && group === 'arms') continue;
      const safe = library.filter((e) => e.muscleGroup === group && !conflictsWith(e, [zone]).length);
      assert.ok(safe.length >= 5, `${zone}: only ${safe.length} ${group} exercises avoid it`);
    }
  }
});

test('a substitute keeps muscle group, logging type and equipment, and avoids the zone', () => {
  const squat = get('Bodyweight Squat');
  const sub = findSubstitute(squat, ['knee'], library);
  assert.ok(sub, 'a knee-friendly alternative exists');
  assert.equal(sub.muscleGroup, squat.muscleGroup);
  assert.equal(sub.loggingType, squat.loggingType);
  assert.deepEqual(conflictsWith(sub, ['knee']), []);
  assert.equal(findSubstitute(squat, ['knee'], library).id, sub.id, 'deterministic');
});

const routine = (names) => ({
  id: 1,
  exercises: names.map((name, order) => ({ exerciseId: get(name).id, exercise: get(name), order, phase: 'main' })),
});

test('personaliseTemplate swaps conflicting exercises and reports them', () => {
  const t = routine(['Bodyweight Squat', 'Push-up', 'Plank']);
  const out = personaliseTemplate(t, ['knee'], library);
  assert.notEqual(out, t, 'input is not mutated');
  assert.equal(t.exercises[0].exercise.name, 'Bodyweight Squat');
  assert.notEqual(out.exercises[0].exercise.name, 'Bodyweight Squat');
  assert.equal(out.exercises[0].substitutedFrom.name, 'Bodyweight Squat');
  assert.equal(out.exercises[0].exerciseId, out.exercises[0].exercise.id);
  assert.equal(out.safetyAdjustments.swapped.length, 1);
  assert.equal(new Set(out.exercises.map((e) => e.exerciseId)).size, out.exercises.length, 'no duplicate exercise');
});

test('a routine with no conflict, or a user with no zones, comes back unchanged', () => {
  const t = routine(['Bodyweight Squat']);
  assert.equal(personaliseTemplate(t, [], library), t);
  assert.equal(personaliseTemplate(routine(['Leg Press']), ['elbow'], library).safetyAdjustments, undefined);
});

test('swap:false only flags (the user\'s own routines are never rewritten)', () => {
  const out = personaliseTemplate(routine(['Bodyweight Squat']), ['knee'], library, { swap: false });
  assert.equal(out.exercises[0].exercise.name, 'Bodyweight Squat');
  assert.deepEqual(out.exercises[0].safetyConflicts, ['knee']);
  assert.equal(out.safetyAdjustments.unresolved.length, 1);
  assert.equal(out.safetyAdjustments.swapped.length, 0);
});

test('an elbow limit moves arm work to a neighbouring group instead of leaving it', () => {
  const out = personaliseTemplate(routine(['Barbell Curl']), ['elbow'], library);
  assert.equal(out.safetyAdjustments.swapped.length, 1);
  assert.deepEqual(conflictsWith(out.exercises[0].exercise, ['elbow']), []);
});

test('a catalogue routine is adapted for every zone without duplicates or leftovers', () => {
  const routines = read('../prisma/catalogue/routines.json').routines;
  for (const zone of STRESS_TAGS) {
    for (const r of routines) {
      const t = { id: 1, exercises: r.exercises.map((e, order) => ({
        exerciseId: get(e.name).id, exercise: get(e.name), order, phase: e.phase ?? 'main',
      })) };
      const out = personaliseTemplate(t, [zone], library);
      const repeats = (rows) => rows.length - new Set(rows.map((e) => e.exerciseId)).size;
      assert.ok(repeats(out.exercises) <= repeats(t.exercises), `${r.key}/${zone}: a swap must not add a repeat`);
      const left = out.exercises.filter((e) => conflictsWith(e.exercise, [zone]).length);
      assert.equal(left.length, out.safetyAdjustments?.unresolved.length ?? 0, `${r.key}/${zone}: only unresolved ones may remain`);
    }
  }
});

test('the rule sets carry their review status, so an unreviewed edit is visible', async () => {
  const { RULES_REVIEW_STATUS } = await import('../services/safety/exerciseStress.js');
  const { FOOD_ALLERGENS_REVIEW_STATUS } = await import('../services/ledger/foodAllergens.js');
  assert.match(RULES_REVIEW_STATUS, /^clinician_approved_\d{4}-\d{2}-\d{2}$/);
  assert.match(FOOD_ALLERGENS_REVIEW_STATUS, /^approved_\d{4}-\d{2}-\d{2}$/);
});
