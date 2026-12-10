import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allergenWarningsFor } from '../services/ledger/allergenWarnings.js';

const food = (name, extra = {}) => ({ name, aliases: [], ...extra });

test('chip allergens match by what the food is called', () => {
  assert.deepEqual(allergenWarningsFor(food('Paneer butter masala'), ['milk']), ['milk']);
  assert.deepEqual(allergenWarningsFor(food('Peanut chikki'), ['peanuts']), ['peanuts']);
  assert.deepEqual(allergenWarningsFor(food('Egg bhurji'), ['egg']), ['egg']);
});

test("the user's own words match as a whole word", () => {
  assert.deepEqual(allergenWarningsFor(food('Mango lassi'), ['mango']), ['mango']);
  assert.deepEqual(allergenWarningsFor(food('Mangoes'), ['mango']), []);
});

test('short keywords do not fire inside other words', () => {
  assert.deepEqual(allergenWarningsFor(food('Tilapia curry'), ['sesame']), []);
  assert.deepEqual(allergenWarningsFor(food('Til ladoo'), ['sesame']), ['sesame']);
  assert.deepEqual(allergenWarningsFor(food('Coconut chutney'), ['tree_nuts']), []);
});

test('aliases and search text count', () => {
  assert.deepEqual(allergenWarningsFor(food('Chilla', { aliases: ['besan omelette'] }), ['egg']), ['egg']);
});

test('no allergies or no food means no warning, and an empty result is not a guarantee', () => {
  assert.deepEqual(allergenWarningsFor(food('Peanut butter'), []), []);
  assert.deepEqual(allergenWarningsFor(null, ['peanuts']), []);
  assert.deepEqual(allergenWarningsFor(food('Dal'), ['peanuts']), []);
});
