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
