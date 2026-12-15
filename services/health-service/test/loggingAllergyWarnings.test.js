// The food log only warns about allergens; it never hides what a person ate.
// Covers the two log surfaces that had no warning: saved meals and photo
// recognition.
import { test } from 'node:test';
import assert from 'node:assert/strict';

let allergies = [];
let ctrl;

const call = async (handler, req = {}) => {
  let body;
  await handler({ userId: 1, query: {}, body: {}, ...req }, { json: (value) => { body = value; return value; }, status: () => ({ json: (value) => { body = value; } }) });
  return body;
};

test('setup', async (t) => {
  const href = (path) => new URL(path, import.meta.url).href;
  t.mock.module(href('../db/prisma.js'), {
    defaultExport: {
      healthGoal: { findUnique: async () => ({ allergies }) },
      healthProfile: { findUnique: async () => null },
      savedMeal: {
        findMany: async () => [
          { id: 1, name: 'Poha breakfast', lines: [{ name: 'Poha, cooked' }, { name: 'Apple' }] },
          { id: 2, name: 'Fruit bowl', lines: [{ name: 'Apple' }] },
        ],
      },
    },
  });
  t.mock.module(href('../services/ledger/foodPhotoService.js'), {
    exports: {
      recognizePhoto: async () => ({
        isFood: true,
        items: [{ name: 'Poha, cooked', proposedName: 'poha' }, { name: 'Apple', proposedName: 'apple' }],
        unmatched: [{ name: 'peanut chutney' }],
      }),
    },
  });
  ctrl = await import('../controllers/ledgerController.js');
});

test('saved meals carry allergen warnings and are never removed', async () => {
  allergies = ['peanuts'];
  const { data } = await call(ctrl.listSavedMeals);
  assert.equal(data.length, 2, 'nothing is hidden');
  assert.deepEqual(data[0].allergenWarnings, ['peanuts']);
  assert.deepEqual(data[0].lines.map((l) => l.allergenWarnings), [['peanuts'], []]);
  assert.deepEqual(data[1].allergenWarnings, []);
});

test('saved meals are untouched when the user listed no allergies', async () => {
  allergies = [];
  const { data } = await call(ctrl.listSavedMeals);
  assert.equal(data[0].allergenWarnings, undefined);
});

test('photo results flag recognised and unmatched foods but keep every item', async () => {
  allergies = ['peanuts'];
  const { data } = await call(ctrl.recognizeFoodPhoto, { file: { buffer: Buffer.from('x'), mimetype: 'image/jpeg' } });
  assert.equal(data.items.length, 2);
  assert.deepEqual(data.items.map((i) => i.allergenWarnings), [['peanuts'], []]);
  assert.deepEqual(data.unmatched[0].allergenWarnings, ['peanuts']);
});
