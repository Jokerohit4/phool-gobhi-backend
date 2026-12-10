import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCsv, reviewDecisions } from '../prisma/seed/indb/sugarReview.js';

const indb = JSON.parse(readFileSync(new URL('../prisma/seed/indb/indb.seed.json', import.meta.url), 'utf8')).foods;

test('every INDB food carries a free-sugar value that fits inside its carbohydrate', () => {
  assert.equal(indb.length, 1014);
  const missing = indb.filter((f) => typeof f.sugarG !== 'number');
  assert.deepEqual(missing.map((f) => f.code), []);
  // Free sugar is part of carbohydrate (add_sugar.py caps the one INDB row that says otherwise).
  const over = indb.filter((f) => f.sugarG > (f.carbsG ?? 0));
  assert.deepEqual(over.map((f) => f.code), []);
  assert.ok(indb.every((f) => f.sugarG >= 0 && f.sugarG <= 100));
});

test('sugar is the only thing added: sweets are sweet, plain dals are not', () => {
  const by = (re) => indb.find((f) => re.test(f.name));
  assert.ok(by(/^Royal icing/i).sugarG > 80);
  assert.ok(by(/^Washed urad dal/i).sugarG < 1);
});

test('csv parsing handles quotes, commas and blank lines', () => {
  assert.deepEqual(parseCsv('a,"b,c","d ""e"""\n\n1,2,3\n'), [['a', 'b,c', 'd "e"'], ['1', '2', '3']]);
});

const HEADER = 'starter_food,suggested_bucket,candidate_1,candidate_2,candidate_3,nutritionist_decision,free_sugar_g_per_100g,source';

test('only complete, plausible, sourced decisions are accepted', () => {
  const sheet = [
    HEADER,
    'Sugar,needs_value,,,,,100,USDA SR Legacy',
    'Honey,needs_value,,,,,82,',
    'Jam,needs_value,,,,,150,label',
    'Tomato,whole_food,,,,,,',
    'Banana,whole_food,,,,,30,reviewer',
  ].join('\n');
  const carbs = new Map([['sugar', 100], ['honey', 82], ['jam', 60], ['tomato', 4], ['banana', 22]]);
  const { accepted, rejected } = reviewDecisions(sheet, carbs);
  assert.deepEqual(accepted, [{ name: 'Sugar', value: 100, source: 'USDA SR Legacy' }]);
  assert.deepEqual(rejected.map((r) => r.name).sort(), ['Banana', 'Honey', 'Jam']);
  assert.match(rejected.find((r) => r.name === 'Banana').why, /exceeds carbohydrate/);
});

test('a sheet without the expected columns is refused', () => {
  assert.throws(() => reviewDecisions('a,b\n1,2'), /missing columns/);
});

import { FOODS } from '../prisma/seed/foods.seed.js';

test('the filled review sheet passes every rule against the starter foods', () => {
  const sheet = readFileSync(new URL('../prisma/seed/indb/sugar-review.csv', import.meta.url), 'utf8');
  const carbs = new Map(FOODS.map((f) => [f.name.toLowerCase(), f.carbsG]));
  const { accepted, rejected } = reviewDecisions(sheet, carbs);
  assert.deepEqual(rejected, []);
  assert.equal(accepted.length, 138);
  assert.ok(accepted.every((d) => d.source.length > 20));
  const by = (n) => accepted.find((d) => d.name === n);
  assert.equal(by('Sugar').value, 99.8);
  assert.equal(by('Cream').value, 0);
  assert.equal(by('Banana').value, 0);
  // Dried fruit is counted as free sugar, never zero-filled.
  assert.ok(by('Dates (khajur)').value > 60);
  assert.ok(by('Raisins (kishmish)').value > 60);
  assert.ok(by('Jalebi').value >= 25);
});

test('every starter food is either covered by INDB, decided on the sheet, or deliberately unknown', () => {
  const sheet = parseCsv(readFileSync(new URL('../prisma/seed/indb/sugar-review.csv', import.meta.url), 'utf8'));
  const names = new Set(sheet.slice(1).map((r) => r[0]));
  const matches = JSON.parse(readFileSync(new URL('../prisma/seed/indb/seed-matches.json', import.meta.url), 'utf8'));
  delete matches._comment;
  const paired = new Set(Object.values(matches).map((n) => n.toLowerCase()));
  const loose = FOODS.filter((f) => !paired.has(f.name.toLowerCase()) && !names.has(f.name));
  assert.deepEqual(loose.map((f) => f.name), []);
});
