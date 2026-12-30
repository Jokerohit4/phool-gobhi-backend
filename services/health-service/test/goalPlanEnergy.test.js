import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksCalorieCut, burnKcal, energyModel, holdingKcal, jobFor } from '../services/plan/goalPlanEnergy.js';
import { boundTargets, tailorNutrition } from '../services/plan/goalPlanTailor.js';
import { normalizeGoalDraft, buildGoalSchedule, goalPlanView } from '../services/plan/goalPlanService.js';
import { micros, sampleDays, todaySoFar } from '../services/plan/goalPlanInsights.js';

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

test('the model gets no name or id, and a failure returns nothing', async () => {
  const model = energyModel(person);
  let sent;
  const input = { model, maintenanceKcal: 2200, concerns: ['thyroid'], ...person, goal: 'weight', lang: 'en', userId: 42, name: 'x' };
  const answer = await tailorNutrition(input, { ask: async (facts) => { sent = facts; return { kcal: 2000, proteinG: 90, fatG: 60, reason: 'ok', noCut: false }; } });
  assert.equal(answer.nutrition.kcal, 2000);
  assert.deepEqual(Object.keys(sent).filter((key) => ['userId', 'name', 'id'].includes(key)), []);
  assert.equal(await tailorNutrition(input, { ask: async () => { throw new Error('down'); } }), null);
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
