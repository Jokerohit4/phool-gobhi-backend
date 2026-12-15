import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FOODS } from '../prisma/seed/foods.seed.js';

const sql = readFileSync(
  new URL('../prisma/migrations/20261215000000_food_catalogue_signoff/migration.sql', import.meta.url), 'utf8',
);

test('the sign-off migration names only foods the catalogue seeds, and all of them', () => {
  const named = [...sql.matchAll(/^ {4}'((?:[^']|'')*)'/gm)].map((m) => m[1].replace(/''/g, "'"));
  const seeded = new Set(FOODS.map((food) => food.name));
  assert.equal(named.length, seeded.size);
  for (const name of named) assert.ok(seeded.has(name), `${name} is in the seed`);
});

test('the sign-off keeps source as estimate and never touches user-made foods', () => {
  assert.match(sql, /"createdByUserId" IS NULL/);
  assert.match(sql, /"source" = 'estimate'/);
  assert.doesNotMatch(sql, /SET[^;]*"source"\s*=/, 'provenance is not relabelled');
});
