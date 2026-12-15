import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FOODS } from '../prisma/seed/foods.seed.js';
import { parseCsv } from '../prisma/seed/indb/sugarReview.js';
import { FRUIT_PARTNERS, FRUITS, OPTIONS, SLOTS } from '../services/diet/dietCatalogue.js';
import {
  BASELINE_KCAL, DAYS, buildDietDay, buildDietWeek, dayIndexOf, dietClassFor, eligible, isDairyFree, optionAllergenHits, optionTotals, scaleFor,
} from '../services/diet/dietRoutine.js';
import { LIFESTYLE_GUIDE } from '../services/diet/lifestyleGuide.js';

const here = (p) => new URL(p, import.meta.url);
const foodByName = new Map(FOODS.map((f) => [f.name, f]));

// Free sugar per 100 g for every starter food: the reviewed sheet, plus the
// foods INDB covers directly.
const sugar = new Map();
{
  const sheet = parseCsv(readFileSync(here('../prisma/seed/indb/sugar-review.csv'), 'utf8'));
  const h = sheet[0];
  const iN = h.indexOf('starter_food');
  const iV = h.indexOf('free_sugar_g_per_100g');
  for (const r of sheet.slice(1)) if (r[iV] !== '' && r[iV] != null) sugar.set(r[iN], Number(r[iV]));
  const matches = JSON.parse(readFileSync(here('../prisma/seed/indb/seed-matches.json'), 'utf8'));
  delete matches._comment;
  const indb = new Map(JSON.parse(readFileSync(here('../prisma/seed/indb/indb.seed.json'), 'utf8')).foods.map((f) => [f.code, f.sugarG]));
  for (const [code, name] of Object.entries(matches)) if (indb.get(code) != null) sugar.set(name, indb.get(code));
}
const optionSugar = (o) => o.items.reduce((t, i) => t + (sugar.get(i.food) ?? NaN) * i.grams / 100, 0);

test('every item is a real catalogue food with a known sugar value', () => {
  for (const o of OPTIONS) for (const i of o.items) {
    assert.ok(foodByName.has(i.food), `${o.id}: unknown food ${i.food}`);
    assert.ok(i.grams > 0, `${o.id}: ${i.food} grams`);
    assert.ok(sugar.has(i.food), `${o.id}: no sugar value for ${i.food}`);
  }
  assert.equal(new Set(OPTIONS.map((o) => o.id)).size, OPTIONS.length, 'option ids are unique');
});

test('options are tagged with the right diet', () => {
  const eggs = /^(Egg|Omelette)/;
  const meat = /^(Chicken|Fish|Mutton|Prawns|Rohu)/;
  for (const o of OPTIONS) {
    const names = o.items.map((i) => i.food);
    const hasMeat = names.some((n) => meat.test(n));
    const hasEgg = names.some((n) => eggs.test(n));
    if (hasMeat) assert.equal(o.diet, 'non_veg', o.id);
    else if (hasEgg) assert.equal(o.diet, 'egg', o.id);
    else assert.equal(o.diet, 'veg', o.id);
  }
});

const CAPS = {
  early_morning: { carbs: 5, kcal: [0, 60] },
  breakfast: { carbs: 50, kcal: [280, 460] },
  mid_morning: { carbs: 22, kcal: [90, 170] },
  lunch: { carbs: 62, kcal: [350, 520] },
  evening: { carbs: 22, kcal: [100, 200] },
  dinner: { carbs: 57, kcal: [340, 480] },
};

test('each option stays inside its slot limits, with little free sugar', () => {
  for (const o of OPTIONS) {
    const t = optionTotals(o);
    const cap = CAPS[o.slot];
    assert.ok(t.carbsG <= cap.carbs, `${o.id} carbs ${t.carbsG}`);
    assert.ok(t.kcal >= cap.kcal[0] && t.kcal <= cap.kcal[1], `${o.id} kcal ${t.kcal}`);
    assert.ok(optionSugar(o) <= 6, `${o.id} free sugar ${optionSugar(o)}`);
    if (['breakfast', 'lunch', 'dinner'].includes(o.slot)) {
      assert.ok(t.proteinG >= 10, `${o.id} protein ${t.proteinG}`);
      assert.ok(t.fibreG >= 4, `${o.id} fibre ${t.fibreG}`);
    }
  }
});

test('the average day matches the provisional condition rules', () => {
  let kcal = 0, carbs = 0, fibre = 0;
  for (const s of SLOTS) {
    const pool = OPTIONS.filter((o) => o.slot === s.key).map((o) => optionTotals(o));
    kcal += pool.reduce((t, x) => t + x.kcal, 0) / pool.length;
    carbs += pool.reduce((t, x) => t + x.carbsG, 0) / pool.length;
    fibre += pool.reduce((t, x) => t + x.fibreG, 0) / pool.length;
  }
  assert.ok(Math.abs(kcal - BASELINE_KCAL) / BASELINE_KCAL < 0.03, `baseline ${BASELINE_KCAL} vs ${Math.round(kcal)}`);
  assert.ok((carbs * 4) / kcal <= 0.45, `carb share ${(carbs * 4) / kcal}`);
  assert.ok(fibre >= 25, `fibre ${fibre}`);
});

test('fruit is never first thing and always comes with fibre or protein', () => {
  for (const o of OPTIONS) {
    const fruit = o.items.filter((i) => FRUITS.has(i.food));
    if (!fruit.length) continue;
    assert.notEqual(o.slot, 'early_morning', o.id);
    assert.ok(o.items.some((i) => FRUIT_PARTNERS.has(i.food)), `${o.id} has no fruit partner`);
    for (const f of fruit) assert.ok(f.grams <= 150, `${o.id} fruit portion`);
  }
});

test('every diet type gets at least three options in every slot', () => {
  for (const cls of ['veg', 'egg', 'non_veg', 'vegan', 'jain']) {
    for (const s of SLOTS) {
      const n = OPTIONS.filter((o) => o.slot === s.key && eligible(o, cls)).length;
      assert.ok(n >= 3, `${cls} / ${s.key}: ${n}`);
    }
  }
  for (const o of OPTIONS.filter((x) => eligible(x, 'vegan'))) assert.ok(isDairyFree(o));
});

test('diet types map to the right class', () => {
  assert.equal(dietClassFor('vegetarian'), 'veg');
  assert.equal(dietClassFor('eggetarian'), 'egg');
  assert.equal(dietClassFor('non_vegetarian'), 'non_veg');
  assert.equal(dietClassFor('vegan'), 'vegan');
  assert.equal(dietClassFor(null), 'non_veg');
  assert.equal(dietClassFor('keto'), 'non_veg');
});

test('days of the week come from the date, Monday first', () => {
  assert.equal(dayIndexOf('2026-12-07'), 0);
  assert.equal(dayIndexOf('2026-12-13'), 6);
  assert.equal(dayIndexOf('2026-02-30'), null);
  assert.equal(dayIndexOf('nonsense'), null);
  assert.equal(DAYS.length, 7);
});

test('a day has every slot with several options, and the week varies', () => {
  const seen = new Set();
  for (let d = 7; d <= 13; d++) {
    const day = buildDietDay({ day: `2026-12-${String(d).padStart(2, '0')}`, dietType: 'non_vegetarian' });
    assert.equal(day.slots.length, SLOTS.length);
    for (const s of day.slots) {
      assert.ok(s.options.length >= 3, `${day.day} ${s.key}`);
      assert.equal(new Set(s.options.map((o) => o.id)).size, s.options.length);
    }
    seen.add(day.slots.find((s) => s.key === 'lunch').options.map((o) => o.id).join());
    assert.ok(day.theme && day.focus && day.movement && day.habit);
  }
  assert.equal(seen.size, 7, 'a different set of lunch options every day');
});

test('a vegetarian never sees egg or meat, a vegan never sees dairy', () => {
  for (let d = 7; d <= 13; d++) {
    const date = `2026-12-${String(d).padStart(2, '0')}`;
    for (const s of buildDietDay({ day: date, dietType: 'vegetarian' }).slots) for (const o of s.options) assert.equal(o.diet, 'veg');
    const vegan = buildDietDay({ day: date, dietType: 'vegan' });
    for (const s of vegan.slots) for (const o of s.options) assert.ok(isDairyFree(OPTIONS.find((x) => x.id === o.id)));
  }
});

test('portions scale to the calorie target, within limits', () => {
  assert.equal(scaleFor(null), 1);
  assert.equal(scaleFor(BASELINE_KCAL), 1);
  assert.equal(scaleFor(5000), 1.4);
  assert.equal(scaleFor(500), 0.8);
  const base = buildDietDay({ day: '2026-12-07', targetKcal: BASELINE_KCAL });
  const big = buildDietDay({ day: '2026-12-07', targetKcal: 1900 });
  const a = base.slots[3].options[0];
  const b = big.slots[3].options[0];
  assert.ok(b.totals.kcal > a.totals.kcal);
  assert.ok(a.items.every((i) => i.label !== null) && b.items.every((i) => i.label === null));
  // Water is never scaled.
  const water = big.slots[0].options.flatMap((o) => o.items).find((i) => i.food === 'Water');
  assert.equal(water.grams, 250);
});

test('suggested options never include an allergen the user listed', () => {
  const allergyCases = [['peanuts'], ['milk'], ['wheat_gluten'], ['egg'], ['tree_nuts'], ['soy'], ['mustard'], ['sesame'], ['dairy', 'nuts']];
  for (const allergies of allergyCases) {
    for (let d = 1; d <= 7; d++) {
      const day = buildDietDay({ day: `2026-12-${String(d).padStart(2, '0')}`, dietType: 'non_vegetarian', allergies });
      for (const option of day.slots.flatMap((s) => s.options)) {
        assert.deepEqual(optionAllergenHits(OPTIONS.find((x) => x.id === option.id), allergies), [], `${option.id} for ${allergies}`);
        assert.deepEqual(option.allergenWarnings, [], `${option.id} must not need a warning`);
      }
    }
  }
});

test('a peanut allergy removes the peanut options but keeps the day full', () => {
  const day = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian', allergies: ['peanuts'] });
  const ids = day.slots.flatMap((s) => s.options).map((o) => o.id);
  assert.ok(!ids.includes('bf-chilla'), 'the chilla option carries peanuts');
  assert.ok(day.slots.filter((s) => s.options.length > 0).length >= 5, 'most meals still have options');
  assert.equal(buildDietDay({ day: '2026-12-07' }).slots.flatMap((s) => s.options).filter((o) => o.allergenWarnings.length).length, 0);
});

test('a slot with nothing safe says so instead of offering a risky option', () => {
  const day = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian', allergies: ['peanuts', 'tree_nuts', 'milk', 'wheat_gluten', 'egg', 'soy', 'mustard', 'sesame'] });
  for (const slot of day.slots) {
    if (slot.options.length === 0) assert.equal(slot.noSafeOptions, true, slot.key);
  }
  assert.ok(day.slots.some((s) => s.options.length > 0), 'the water and tea slot always has something');
  const week = buildDietWeek({ day: '2026-12-07', dietType: 'vegetarian', allergies: ['milk', 'wheat_gluten', 'peanuts'] });
  assert.equal(week.days.length, 7);
});

test('a bad date gives no day, and condition awareness follows the profile', () => {
  assert.equal(buildDietDay({ day: 'x' }), null);
  assert.equal(buildDietDay({ day: '2026-12-07' }).conditionAware, false);
  assert.equal(buildDietDay({ day: '2026-12-07', clinical: { conditionType: 'diabetes' } }).conditionAware, true);
});

test('the lifestyle guide is complete and never names a medicine', () => {
  const ids = LIFESTYLE_GUIDE.map((s) => s.id);
  for (const id of ['eating-rhythm', 'food-choices', 'movement', 'sleep-stress', 'hydration', 'alcohol-tobacco', 'tracking', 'see-a-doctor']) {
    assert.ok(ids.includes(id), id);
  }
  for (const s of LIFESTYLE_GUIDE) {
    assert.ok(s.title && s.summary && s.points.length >= 4, s.id);
  }
  const text = JSON.stringify([LIFESTYLE_GUIDE, OPTIONS, DAYS]).toLowerCase();
  for (const word of ['metformin', 'insulin', 'glimepiride', 'tablet', 'dosage', 'sitagliptin']) assert.ok(!text.includes(word), word);
});

test('the routes are wired with the right gates', () => {
  const routes = readFileSync(here('../routes/ledger.js'), 'utf8');
  assert.match(routes, /router\.get\('\/ledger\/diet-routine', \.\.\.nutrition, ledgerCtrl\.getDietRoutine\)/);
  assert.match(routes, /router\.get\('\/ledger\/diet-routine\/week', \.\.\.nutrition, ledgerCtrl\.getDietWeek\)/);
  assert.match(routes, /router\.get\('\/ledger\/lifestyle-guide', \.\.\.nutrition, ledgerCtrl\.getLifestyleGuide\)/);
  const ctrl = readFileSync(here('../controllers/ledgerController.js'), 'utf8');
  assert.match(ctrl, /export const getDietRoutine = handle/);
  assert.match(ctrl, /export const getLifestyleGuide = handle/);
  assert.match(ctrl, /import \{ currentNutritionTarget \}/);
});

test('a Jain user sees only options without onion, garlic or root vegetables', async () => {
  const { JAIN_EXCLUDED } = await import('../services/diet/dietCatalogue.js');
  for (let d = 7; d <= 13; d++) {
    const day = buildDietDay({ day: `2026-12-${String(d).padStart(2, '0')}`, dietType: 'jain' });
    assert.ok(day.notes.some((n) => /onion, garlic/.test(n)));
    for (const s of day.slots) {
      assert.ok(s.options.length >= 3, `${day.day} ${s.key}`);
      for (const o of s.options) {
        assert.equal(o.diet, 'veg');
        for (const i of OPTIONS.find((x) => x.id === o.id).items) assert.ok(!JAIN_EXCLUDED.has(i.food), `${o.id}: ${i.food}`);
      }
    }
  }
  const veg = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian' });
  assert.ok(!veg.notes.some((n) => /onion, garlic/.test(n)));
});

test('options carry the food ids and log slots the app needs to log them', () => {
  const ids = new Map([['Apple', 11], ['Almonds', 12]]);
  const day = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian', foodIds: ids });
  assert.deepEqual(day.slots.map((s) => s.logSlot), ['snack', 'breakfast', 'snack', 'lunch', 'snack', 'dinner']);
  const items = day.slots.flatMap((s) => s.options.flatMap((o) => o.items));
  assert.ok(items.some((i) => i.food === 'Apple' && i.foodItemId === 11) || !items.some((i) => i.food === 'Apple'));
  assert.ok(items.every((i) => i.foodItemId === null || Number.isInteger(i.foodItemId)));
  assert.ok(buildDietDay({ day: '2026-12-07' }).slots.flatMap((s) => s.options.flatMap((o) => o.items)).every((i) => i.foodItemId === null));
});

test('the day carries the user targets for everyone who has them', () => {
  const targets = { kcal: 1800, proteinG: 90, carbsG: 200, fibreG: 28 };
  assert.deepEqual(buildDietDay({ day: '2026-12-07', targets }).targets, targets);
  assert.equal(buildDietDay({ day: '2026-12-07' }).targets, null);
});
