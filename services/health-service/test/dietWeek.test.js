import test from 'node:test';
import assert from 'node:assert/strict';
import { OPTIONS } from '../services/diet/dietCatalogue.js';
import { buildDietDay, buildDietWeek, goalKeyFor, optionTotals, rankForGoal } from '../services/diet/dietRoutine.js';
import { FOOD_GROUP, GROUP_ORDER, NOT_SHOPPED, aggregate } from '../services/diet/shoppingList.js';
import hi from '../services/diet/dietText.hi.js';
import hinglish from '../services/diet/dietText.hinglish.js';

const foods = [...new Set(OPTIONS.flatMap((o) => o.items.map((i) => i.food)))];

test('every catalogue food has a shopping group (except tap water)', () => {
  for (const f of foods) assert.ok(NOT_SHOPPED.has(f) || FOOD_GROUP.has(f), f);
  for (const g of FOOD_GROUP.values()) assert.ok(GROUP_ORDER.includes(g));
});

test('the shopping list sums grams, rounds them and skips water', () => {
  const groups = aggregate([
    { food: 'Apple', grams: 112 }, { food: 'Apple', grams: 120 }, { food: 'Water', grams: 300 },
    { food: 'Tomato', grams: 3 }, { food: 'Mystery', grams: 50 },
  ]);
  assert.deepEqual(groups.map((g) => g.key), ['vegetables', 'fruit', 'other']);
  assert.equal(groups.find((g) => g.key === 'fruit').items[0].grams, 230);
  assert.equal(groups.find((g) => g.key === 'vegetables').items[0].grams, 10);
  assert.ok(!JSON.stringify(groups).includes('Water'));
});

test('a week runs Monday to Sunday from any day in it', () => {
  for (const d of ['2026-12-07', '2026-12-10', '2026-12-13']) {
    const w = buildDietWeek({ day: d, dietType: 'vegetarian' });
    assert.equal(w.weekStart, '2026-12-07');
    assert.deepEqual(w.days.map((x) => x.day), ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
    assert.ok(w.days.every((x) => x.slots.length === 6 && x.slots.every((s) => s.pick?.id)));
  }
  assert.equal(buildDietWeek({ day: 'nope' }), null);
});

test('the suggested pick is the first option of the day, and the list covers every pick', () => {
  const w = buildDietWeek({ day: '2026-12-09', dietType: 'jain' });
  const day = buildDietDay({ day: '2026-12-10', dietType: 'jain' });
  assert.deepEqual(w.days[3].slots.map((s) => s.pick.id), day.slots.map((s) => s.options[0].id));
  assert.equal(w.shoppingList.basedOn, 'first_option');
  const listed = new Set(w.shoppingList.groups.flatMap((g) => g.items.map((i) => i.food)));
  for (const d of w.days) for (const s of d.slots) {
    const opt = OPTIONS.find((o) => o.id === s.pick.id);
    for (const i of opt.items) assert.ok(NOT_SHOPPED.has(i.food) || listed.has(i.food), i.food);
  }
  // a Jain list never includes the foods Jain eating leaves out
  assert.ok(!listed.has('Onion') && !listed.has('Carrot') && !listed.has('Potato, boiled'));
});

test('the week is localised, and group titles and food names are translated', () => {
  for (const [lang, t] of [['hi', hi], ['hinglish', hinglish]]) {
    const w = buildDietWeek({ day: '2026-12-07', dietType: 'vegetarian', lang });
    assert.equal(w.days[0].theme, t.days[0].theme);
    for (const g of w.shoppingList.groups) {
      assert.equal(g.title, t.groups[g.key]);
      for (const i of g.items) assert.equal(i.name, t.foods[i.food]);
    }
  }
  for (const t of [hi, hinglish]) {
    for (const g of GROUP_ORDER) assert.ok(t.groups?.[g], g);
    for (const k of ['goal_build_muscle', 'goal_recomp', 'goal_lose_fat', 'goal_endurance']) assert.ok(t.notes[k], k);
  }
});

test('goals shape the options without breaking any limit', () => {
  assert.equal(goalKeyFor(['general_health', 'lose_fat']), 'lose_fat');
  assert.equal(goalKeyFor(['general_health', 'doctor_plan']), null);
  assert.equal(goalKeyFor(undefined), null);
  const base = buildDietDay({ day: '2026-12-08', dietType: 'non_vegetarian' });
  assert.equal(base.goal, null);
  const protein = (d) => d.slots.filter((s) => s.key !== 'early_morning').flatMap((s) => s.options).reduce((a, o) => a + o.totals.proteinG / Math.max(o.totals.kcal, 1), 0);
  let withGoal = 0;
  let without = 0;
  for (let n = 7; n <= 13; n++) {
    const day = `2026-12-${String(n).padStart(2, '0')}`;
    const g = buildDietDay({ day, dietType: 'non_vegetarian', goals: ['build_muscle'] });
    const b = buildDietDay({ day, dietType: 'non_vegetarian' });
    assert.ok(g.notes.includes('Your goal is building muscle, so these options lean towards protein. Try to have some protein at every meal.'));
    for (const s of g.slots) assert.ok(s.options.length >= 3, s.key);
    withGoal += protein(g);
    without += protein(b);
  }
  assert.ok(withGoal > without * 1.05, 'over a week the muscle goal leans towards protein');
});

test('ranking keeps every option and only reorders', () => {
  const pool = OPTIONS.filter((o) => o.slot === 'dinner' && o.diet === 'veg');
  for (const goal of ['build_muscle', 'recomp', 'lose_fat']) {
    const r = rankForGoal(pool, goal);
    assert.equal(r.length, pool.length);
    assert.deepEqual(new Set(r.map((o) => o.id)), new Set(pool.map((o) => o.id)));
  }
  const m = rankForGoal(pool, 'build_muscle').map((o) => optionTotals(o, 1)).map((t) => t.proteinG / t.kcal);
  assert.deepEqual([...m].sort((a, b) => b - a), m);
  assert.equal(rankForGoal(pool, 'endurance'), pool);
});

test('every diet class still gets enough options when a goal narrows the pool', () => {
  for (const dietType of ['vegetarian', 'vegan', 'jain', 'eggetarian', 'non_vegetarian']) {
    for (const goals of [['build_muscle'], ['lose_fat'], ['recomp'], ['endurance']]) {
      const d = buildDietDay({ day: '2026-12-09', dietType, goals });
      for (const s of d.slots) assert.ok(s.options.length >= 3, `${dietType} ${goals} ${s.key}`);
    }
  }
});
