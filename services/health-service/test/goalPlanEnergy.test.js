import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksCalorieCut, burnKcal, energyModel, holdingKcal, jobFor } from '../services/plan/goalPlanEnergy.js';
import { missingDetails } from '../services/plan/goalPlanContext.js';
import { askGemini, boundActivity, boundTargets, generatePlan } from '../services/plan/goalPlanTailor.js';
import { normalizeGoalDraft, buildGoalSchedule, goalPlanView } from '../services/plan/goalPlanService.js';
import { mealsByCount, micros, sampleDays, todaySoFar } from '../services/plan/goalPlanInsights.js';

const person = { weightKg: 70, heightCm: 170, age: 30, sex: 'male' };
const draft = { type: 'weight', title: 'Goal', days: 10, steps: 4000, walkDays: [1, 3], walkMinutes: 20, waterMl: 2000, sleepMinutes: 420, workouts: [], nutrition: null };

test('the job sets the day and only steps beyond it count again', () => {
  const model = energyModel(person);
  assert.ok(model.jobs.field.kcal > model.jobs.feet.kcal && model.jobs.feet.kcal > model.jobs.desk.kcal);
  const desk = burnKcal(model, { ...draft, job: 'desk', steps: 3000 });
  assert.equal(desk, model.restKcal + model.jobs.desk.kcal);
  assert.equal(burnKcal(model, { ...draft, job: 'field', steps: 9000 }), model.restKcal + model.jobs.field.kcal);
  assert.equal(burnKcal(model, { ...draft, job: 'desk', steps: 8000, walking: false }), desk);
  const training = burnKcal(model, { ...draft, job: 'desk', steps: 3000, workouts: [{ minutes: 70 }] });
  assert.equal(training - desk, Math.round(70 * model.kcalPerWorkoutMinute / 7));
  assert.equal(holdingKcal(model, draft) % 10, 0);
  assert.ok(holdingKcal(model, draft) >= burnKcal(model, draft));
  assert.equal(energyModel({ ...person, sex: undefined }), null);
  assert.equal(jobFor({ occupation: 'on_feet' }), 'feet');
  assert.equal(jobFor({}), 'desk');
});

test('some situations are never cut', () => {
  for (const text of ['I am pregnant', 'breastfeeding', 'had an eating disorder', 'kidney disease', 'स्तनपान']) {
    assert.ok(blocksCalorieCut([text]), text);
  }
  assert.equal(blocksCalorieCut(['thyroid']), false);
});

test('the limits decide what a model may propose', () => {
  const model = energyModel(person);
  const facts = { model, maintenanceKcal: 2200, weightKg: 70, goal: 'weight' };
  const hard = boundTargets({ kcal: 900, proteinG: 400, fatG: 5, reason: 'x', noCut: false }, facts);
  assert.equal(hard.nutrition.kcal, Math.max(model.floorKcal, 1800));
  assert.equal(hard.nutrition.protein, 126);
  assert.ok(hard.nutrition.fat >= Math.round(hard.nutrition.kcal * 0.2 / 9));
  assert.equal(boundTargets({ kcal: 900, proteinG: 80, fatG: 60, noCut: true }, facts).nutrition.kcal, 2200);
  assert.equal(boundTargets({ kcal: 9000, proteinG: 80, fatG: 60, noCut: false }, facts).nutrition.kcal, 2500);
  assert.equal(boundTargets({ kcal: 'lots' }, facts), null);
});

const answer = {
  kcal: 2000, proteinG: 90, fatG: 60, reason: 'ok', noCut: false,
  steps: 99000, walkDays: [1, 1, 9, 3], walkMinutes: 30, waterMl: 2500, sleepMinutes: 480,
  workouts: [1, 3, 5].map((weekday) => ({
    weekday, title: 'Gym', minutes: 500, exercises: [{ name: `Leg press ${weekday}`, sets: 20, reps: 100 }, { name: '' }],
  })),
};

test('the model sees everything given and its plan is held inside limits', async () => {
  const model = energyModel(person);
  let sent;
  const input = {
    context: { conditions: ['thyroid'], healthProfile: { smoking: 'daily' } }, draft: { ...draft, type: 'weight' },
    model, weightKg: person.weightKg, workoutDays: 2, careful: true, noCut: false, lang: 'en',
  };
  const plan = await generatePlan(input, { ask: async (facts) => { sent = facts; return answer; } });
  assert.deepEqual(sent.conditions, ['thyroid']);
  assert.equal(sent.healthProfile.smoking, 'daily');
  assert.equal(plan.activity.steps, 8000);
  assert.deepEqual(plan.activity.walkDays, [1, 3]);
  assert.equal(plan.activity.workouts.length, 2);
  assert.deepEqual(plan.activity.workouts[0].exercises, [{ name: 'Leg press 1', sets: 5, reps: 25 }]);
  assert.equal(plan.activity.workouts[0].minutes, 45);
  normalizeGoalDraft({ ...draft, ...plan.activity, nutrition: plan.nutrition });
  assert.equal(await generatePlan(input, { ask: async () => ({ ...answer, workouts: [] }) }), null);
  assert.equal(await generatePlan(input, { ask: async () => { throw new Error('down'); } }), null);
});

test('walking can be switched off and the job sets where steps start', () => {
  const off = normalizeGoalDraft({ ...draft, walking: false, job: 'desk', place: 'home' });
  assert.equal(off.walking, false);
  const tasks = buildGoalSchedule(off, '2026-12-30').flatMap((day) => day.tasks.map((task) => task.key));
  assert.ok(!tasks.includes('steps') && !tasks.includes('walk'));
  const field = normalizeGoalDraft({ ...draft, job: 'field', steps: 10000 });
  assert.equal(buildGoalSchedule(field, '2026-12-30')[0].tasks[0].amount, 9000);
  assert.equal(normalizeGoalDraft(draft).walking, undefined);
  assert.throws(() => normalizeGoalDraft({ ...draft, job: 'sailor' }));
  const view = goalPlanView({ draft: off, startDate: '2026-12-30', schedule: buildGoalSchedule(off, '2026-12-30'), completions: {} }, '2026-12-30');
  assert.equal(view.plan.milestone.total, 0);
});

test('micros follow sex and the sample day leaves allergens out', async () => {
  assert.ok(micros({ sex: 'female', age: 30, kcal: 2000 }).iron > micros({ sex: 'male', age: 30, kcal: 2000 }).iron);
  const days = sampleDays({ today: '2026-12-30', diet: 'vegetarian', kcal: 1800, allergies: ['peanuts'], lang: 'en' });
  assert.ok(days.length && days[0].length);
  assert.ok(days.flat().every((meal) => !/peanut/i.test(meal.name)));
  const none = await todaySoFar({}, 1, '2026-12-30', { restKcal: 1600, includeFood: true });
  assert.deepEqual(none, { eaten: null, burned: null });
});

test('nothing is planned until every detail is there', () => {
  const all = {
    profile: { gender: 'female', dateOfBirth: '1996-01-01', currentlyWorksOut: true },
    health: { occupation: 'desk', dietType: 'jain', allergyStatus: 'none' },
    heightCm: 165, weightKg: 60, healthAnswered: true, wantsWorkouts: true, place: 'home', days: 3,
  };
  assert.deepEqual(missingDetails(all), []);
  assert.deepEqual(missingDetails({ ...all, weightKg: null, healthAnswered: false, days: null }), ['weight', 'days', 'health']);
  assert.deepEqual(missingDetails({ ...all, wantsWorkouts: false, place: null, days: null }), []);
});

test('Sunday is 0 for the app, and a missing session is not accepted', () => {
  const move = { name: 'Squat', sets: 2, reps: 8 };
  const session = (weekday) => ({ weekday, title: 'Legs', minutes: 30, exercises: [{ ...move, name: `Squat ${weekday}` }] });
  const draft = { steps: 5000, walkDays: [1], walkMinutes: 20, waterMl: 2000, sleepMinutes: 420 };
  const activity = boundActivity({ walkDays: [7, 1], workouts: [session(7), session(2)] }, draft, { workoutDays: 2 });
  assert.deepEqual(activity.walkDays, [0, 1]);
  assert.deepEqual(activity.workouts.map((workout) => workout.weekday), [0, 2]);
  assert.equal(boundActivity({ workouts: [session(1)] }, draft, { workoutDays: 4 }), null);
  // The same session copied across the week is not a plan.
  const copies = [1, 3].map((weekday) => ({ weekday, title: 'Legs', minutes: 30, exercises: [move] }));
  assert.equal(boundActivity({ workouts: copies }, draft, { workoutDays: 2 }), null);
});

test('a failed or unusable answer moves on to the next provider', async () => {
  const model = energyModel({ weightKg: 80, heightCm: 175, age: 30, sex: 'male' });
  const draft = { type: 'weight', steps: 5000, walkDays: [1], walkMinutes: 20, waterMl: 2000, sleepMinutes: 420, workouts: [] };
  const good = { kcal: 2000, proteinG: 100, fatG: 60, reason: 'ok', workouts: [] };
  const asked = [];
  const provider = (name, reply) => ({ name, limitMs: 20000, ask: async () => {
    asked.push(name);
    if (reply instanceof Error) throw reply;
    return reply;
  } });
  const input = { context: {}, draft, model, weightKg: 80, workoutDays: 0 };
  const plan = await generatePlan(input, { providers: [provider('gemini', new Error('returned 503')), provider('groq', good)] });
  assert.equal(plan.nutrition.protein, 100);
  assert.deepEqual(asked, ['gemini', 'groq']);
  let reason;
  assert.equal(await generatePlan(input, { providers: [provider('groq', {})], onFailure: (r) => { reason = r; } }), null);
  assert.equal(reason, 'invalid');
});

test('calories never pass what the app can save', () => {
  const model = { floorKcal: 2000, maxDeficitKcal: 900 };
  const answer = { kcal: 4810, proteinG: 150, fatG: 120 };
  const body = { model, maintenanceKcal: 4700, weightKg: 130, goal: 'routine' };
  assert.equal(boundTargets(answer, body).nutrition.kcal, 4500);
  assert.equal(boundTargets({ ...answer, noCut: true }, body), null);
});

test('thinking is held down in the way each Gemini generation takes', async () => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push(JSON.parse(options.body).generationConfig.thinkingConfig);
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{}' }] } }] }) };
  };
  try {
    for (const model of ['gemini-2.5-flash', 'gemini-3.5-flash']) {
      process.env.GOAL_PLAN_MODEL = model;
      await askGemini({}, 'en', 1000);
    }
  } finally {
    globalThis.fetch = real;
    delete process.env.GOAL_PLAN_MODEL;
  }
  assert.deepEqual(sent, [{ thinkingBudget: 0 }, { thinkingLevel: 'low' }]);
});

test('someone training is given more than the everyday minimum of protein', () => {
  const facts = { model: { floorKcal: 1500, maxDeficitKcal: 500 }, maintenanceKcal: 2400, weightKg: 95, goal: 'weight' };
  const answer = { kcal: 2000, proteinG: 60, fatG: 60, noCut: false };
  assert.equal(boundTargets(answer, facts).nutrition.protein, 76);
  assert.equal(boundTargets(answer, { ...facts, training: true }).nutrition.protein, 114);
});

test('meals are laid out for two to five a day', () => {
  const byCount = mealsByCount({ today: '2026-12-31', diet: 'vegetarian', kcal: 2000, allergies: [], lang: 'en' });
  for (const count of [2, 3, 4, 5]) assert.equal(byCount[count][0].length, count, String(count));
  assert.ok(byCount[2][0][0].kcal > byCount[5][0][0].kcal);
});
