import test from 'node:test';
import assert from 'node:assert/strict';
import { FOODS } from '../prisma/seed/foods.seed.js';
import { adviceFor, adviceForUser, isWholeFruit } from '../services/ledger/foodAdvice.js';

test('whole fruits get both tips', () => {
  for (const name of ['Banana', 'Apple', 'Orange', 'Papaya', 'Guava', 'Mango', 'Pomegranate', 'Watermelon',
    'Chikoo (sapodilla)', 'Jamun', 'Sitaphal (custard apple)', 'Grapes', 'Kiwi', 'Pineapple']) {
    assert.deepEqual(adviceFor({ name }), ['fruit_with_fibre', 'fruit_not_empty_stomach'], name);
  }
});

test('juices, shakes, sweets and the unripe banana vegetable are not whole fruit', () => {
  for (const name of ['Orange juice', 'Mango milkshake (Aam milkshake)', 'Banana, raw (unripe)', 'Apple jam (Seb ka murabba)',
    'Orange cake', 'Pineapple milkshake', 'Stewed apple with custard', 'Pomegranate raita', 'Jam', 'Tomato', 'Rice, cooked (white)', 'Apple pie']) {
    assert.deepEqual(adviceFor({ name }), [], name);
  }
});

test('in the starter catalogue exactly the fruit rows are tagged', () => {
  const tagged = FOODS.filter(isWholeFruit).map((f) => f.name).sort();
  assert.deepEqual(tagged, ['Apple', 'Banana', 'Chikoo (sapodilla)', 'Dates (khajur)', 'Grapes', 'Guava', 'Jamun', 'Kiwi', 'Mango',
    'Orange', 'Papaya', 'Pineapple', 'Pomegranate', 'Raisins (kishmish)', 'Sitaphal (custard apple)', 'Watermelon']);
});

test('the tip is shown only to people with a diabetes or prediabetes condition', () => {
  const apple = { name: 'Apple' };
  assert.deepEqual(adviceForUser(apple, null), []);
  assert.deepEqual(adviceForUser(apple, { conditionType: 'diabetes', onMedication: false }), ['fruit_with_fibre', 'fruit_not_empty_stomach']);
  assert.deepEqual(adviceForUser(apple, { conditionType: 'prediabetes', onMedication: true }), ['fruit_with_fibre', 'fruit_not_empty_stomach']);
  assert.deepEqual(adviceForUser({ name: 'Roti' }, { conditionType: 'diabetes' }), []);
});
