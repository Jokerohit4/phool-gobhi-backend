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
  // A plural is the same food: for an allergy, over-warning beats missing it.
  assert.deepEqual(allergenWarningsFor(food('Mangoes'), ['mango']), ['mango']);
  assert.deepEqual(allergenWarningsFor(food('Mangosteen'), ['mango']), []);
});

test('everyday words map to the allergen chips', () => {
  assert.deepEqual(allergenWarningsFor(food('Peanuts'), ['peanut']), ['peanut']);
  assert.deepEqual(allergenWarningsFor(food('Paneer'), ['dairy']), ['dairy']);
  assert.deepEqual(allergenWarningsFor(food('Paneer'), ['lactose']), ['lactose']);
  assert.deepEqual(allergenWarningsFor(food('Roti / chapati'), ['gluten']), ['gluten']);
  assert.deepEqual(allergenWarningsFor(food('Prawns, cooked'), ['seafood']), ['seafood']);
  assert.deepEqual(allergenWarningsFor(food('Almonds'), ['nuts']), ['nuts']);
  assert.deepEqual(allergenWarningsFor(food('Apple'), ['nuts']), []);
});

test('dishes whose recipe carries an allergen the name hides are caught', () => {
  assert.deepEqual(allergenWarningsFor(food('Poha, cooked'), ['peanuts']), ['peanuts']);
  assert.deepEqual(allergenWarningsFor(food('Khichdi'), ['milk']), ['milk']);
  assert.deepEqual(allergenWarningsFor(food('Sambar'), ['mustard']), ['mustard']);
  assert.deepEqual(allergenWarningsFor(food('Pav bhaji'), ['wheat_gluten']), ['wheat_gluten']);
  assert.deepEqual(allergenWarningsFor(food('Poha, cooked'), ['egg']), []);
});

test('ingredient names count when a food has them', () => {
  assert.deepEqual(allergenWarningsFor(food('House chutney', { ingredients: [{ name: 'roasted peanuts' }, 'salt'] }), ['peanuts']), ['peanuts']);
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
