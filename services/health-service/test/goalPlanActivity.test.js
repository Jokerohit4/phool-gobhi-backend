import assert from 'node:assert/strict';
import test from 'node:test';
import { readGoalActivity } from '../services/plan/goalPlanActivity.js';
import { applyGoalDayTargets } from '../services/plan/goalPlanTargets.js';
import { goalPlanView } from '../services/plan/goalPlanService.js';

const day = '2026-11-25';
const label = (key, amount, points = 10) => ({ key, amount, points });
const schedule = [{ date: day, nutrition: { kcal: 2000, protein: 95, carbs: 270, fat: 60 }, tasks: [
  label('steps', 4500), label('sleep', 420), label('water', 1000),
  label('walk', 10), label('workout-first', 25, 20), label('workout-second', 30, 20),
  label('calories', 2000), label('protein', 95), label('habit-breathing', null, 5),
] }];

test('real logs count once and leave subjective habits for a check-in', async () => {
  const prisma = {
    dailyActivityMetric: { findMany: async () => [{ date: day, steps: 4800 }] },
    biometricEntry: { findMany: async () => [{ localDate: day, metric: 'sleep_minutes', value: 450 }] },
    waterLog: { findMany: async () => [{ localDate: day, ml: 500 }, { localDate: day, ml: 500 }] },
    foodLog: { findMany: async () => [{ localDate: day, slot: 'lunch', nutrients: { kcal: 2000, proteinG: 100 } }] },
    workoutSession: { findMany: async ({ where }) => where.endedAt === null ? [] : [{ localDate: day }] },
    exerciseRecord: { findMany: async () => [{ startedAt: new Date(day + 'T08:00:00Z'), durationSeconds: 720 }] },
  };
  const { completed: activity } = await readGoalActivity(prisma, 42, schedule, { device: true, body: true, water: true, food: true });
  assert.deepEqual(activity[day], ['steps', 'sleep', 'water', 'walk', 'workout-first', 'calories', 'protein']);
  const { plan } = goalPlanView({
    startDate: day, draft: { type: 'appearance', walkDays: [], workouts: [] },
    schedule, completions: { [day]: ['steps', 'habit-breathing'] },
  }, day, activity);
  assert.equal(plan.completions[day].filter(key => key === 'steps').length, 1);
  assert.equal(plan.milestone.earned, 20);
});

test('revoked data sources are skipped and manual walk records remain eligible', async () => {
  const prisma = {
    workoutSession: { findMany: async () => [] },
    exerciseRecord: { findMany: async ({ where }) => {
      assert.deepEqual(where.source.in, ['manual', 'gps_tracker']);
      return [];
    } },
  };
  assert.deepEqual(await readGoalActivity(prisma, 42, schedule, {}), { completed: {}, progress: {} });
});

const none = { findMany: async () => [] };
const logs = (over = {}) => ({
  dailyActivityMetric: none, biometricEntry: none, waterLog: none, foodLog: none,
  workoutSession: none, exerciseRecord: none, ...over,
});
const allowed = { device: true, body: true, water: true, food: true };
const meal = (slot, kcal, proteinG) => ({ localDate: day, slot, nutrients: { kcal, proteinG } });
const foodLogs = (...rows) => logs({ foodLog: { findMany: async () => rows } });
const open = (...sets) => ({ localDate: day, exercises: [{ sets: sets.map(completed => ({ completed })) }] });

test('work in progress shows part of its points without completing anything', async () => {
  const { completed, progress } = await readGoalActivity(logs({
    dailyActivityMetric: { findMany: async () => [{ date: day, steps: 2250 }] },
    waterLog: { findMany: async () => [{ localDate: day, ml: 250 }] },
    foodLog: { findMany: async () => [meal('breakfast', 500, 25)] },
    exerciseRecord: { findMany: async () => [{ startedAt: new Date(day + 'T08:00:00Z'), durationSeconds: 300 }] },
    workoutSession: { findMany: async ({ where }) => where.endedAt === null ? [open(true, true, false, false)] : [] },
  }), 42, schedule, allowed);
  assert.deepEqual(completed, {});
  assert.deepEqual(progress[day], {
    steps: { points: 5, value: 2250, target: 4500 },
    water: { points: 3, value: 250, target: 1000 },
    walk: { points: 5, value: 5, target: 10 },
    'workout-first': { points: 10, value: 2, target: 4 },
    calories: { points: 3, value: 500, target: 2000 },
    protein: { points: 3, value: 25, target: 95 },
  });
});

test('a workout still open never shows its full points', async () => {
  const { completed, progress } = await readGoalActivity(logs({
    workoutSession: { findMany: async ({ where }) => where.endedAt === null ? [open(true, true)] : [] },
  }), 42, schedule, allowed);
  assert.deepEqual(completed, {});
  assert.equal(progress[day]['workout-first'].points, 19);
});

test('eating past the target adds nothing and does not complete it', async () => {
  const { completed, progress } = await readGoalActivity(
    foodLogs(meal('lunch', 2600, 40)), 42, schedule, allowed);
  assert.equal(completed[day], undefined);
  assert.equal(progress[day].calories.points, 10);
});

test('a plan that must not reward eating less pays for meals logged, not calories', async () => {
  const care = [{ ...schedule[0], tasks: [label('meals'), label('calories', 2000)] }];
  const read = (...rows) => readGoalActivity(foodLogs(...rows), 42, care, allowed, { byLogging: true });
  const small = (await read(meal('breakfast', 150, 5))).progress[day];
  const large = (await read(meal('breakfast', 900, 5))).progress[day];
  assert.equal(small.calories.points, large.calories.points);
  assert.deepEqual(small.meals, { points: 3, value: 1, target: 3 });
  const all = await read(meal('breakfast', 300, 5), meal('lunch', 300, 5), meal('dinner', 300, 5));
  assert.equal(all.progress[day].meals.points, 10);
  assert.equal((await read(meal('snack', 90, 1))).progress[day].meals.points, 1);
});

test('the same day supplies food targets while confirmed clinician fields take priority', () => {
  const base = { kcal: 1900, proteinG: 90, doctorPlan: { targetFields: ['kcal'] } };
  const target = applyGoalDayTargets(base, schedule[0]);
  assert.equal(target.kcal, 1900);
  assert.equal(target.proteinG, 95);
  assert.equal(target.stepsPerDay, 4500);
  assert.equal(target.sleepMinutes, 420);
  assert.deepEqual(applyGoalDayTargets(base, null), base);
});
