// GET /api/gyms pagination: default unchanged, optional limit/offset, hard cap.
// Run with: node --experimental-test-module-mocks --test
import { test } from 'node:test';
import assert from 'node:assert/strict';

let rows = [];
const queries = [];
let listGyms, MAX_GYM_LIST_LIMIT;

function matches(where, row) {
  if (where.id && !where.id.in.includes(row.id)) return false;
  if (where.amenities && !where.amenities.hasEvery.every((amenity) => row.amenities.includes(amenity))) return false;
  for (const field of ['lat', 'lng']) {
    if (where[field]?.gte > row[field] || where[field]?.lte < row[field]) return false;
  }
  return (!where.AND || where.AND.every((clause) => matches(clause, row)))
    && (!where.OR || where.OR.some((clause) => matches(clause, row)));
}

test('setup', async (t) => {
  t.mock.module('@prisma/client', {
    exports: {
      PrismaClient: class {
        constructor() {
          this.gym = { findMany: async (query) => {
            queries.push(query);
            const { where, select, skip = 0, take = rows.length } = query;
            return rows.filter((row) => matches(where, row)).slice(skip, skip + take).map((row) => {
              if (!select) return { ...row };
              return Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
            });
          } };
        }
      },
      Prisma: {},
    },
  });
  ({ listGyms, MAX_GYM_LIST_LIMIT } = await import('../services/gymService.js'));
});

const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `g${i}`, amenities: [], images: [] }));

test('default response is unchanged for ordinary list sizes', async () => {
  rows = mk(50);
  const out = await listGyms({});
  assert.equal(out.length, 50);
});

test('limit and offset page through the list', async () => {
  rows = mk(50);
  const page = await listGyms({ limit: 10, offset: 5 });
  assert.deepEqual(page.map((g) => g.id), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});

test('hard cap applies with and without limit', async () => {
  rows = mk(MAX_GYM_LIST_LIMIT + 200);
  assert.equal((await listGyms({})).length, MAX_GYM_LIST_LIMIT);
  assert.equal((await listGyms({ limit: 999999 })).length, MAX_GYM_LIST_LIMIT);
});

test('gym details and images load only for the sorted page', async () => {
  rows = [
    { ...mk(1)[0], rating: 1, ratingCount: 1, amenities: ['parking'] },
    { id: 2, rating: 5, ratingCount: 1, amenities: ['parking'], images: [{ id: 8 }] },
    { id: 3, rating: 6, ratingCount: 1, amenities: [], images: [] },
  ];
  queries.length = 0;
  const out = await listGyms({ sort: 'rating', amenities: 'parking', limit: 1 });
  assert.deepEqual(out.map(({ id, images }) => ({ id, images })), [{ id: 2, images: [{ id: 8 }] }]);
  assert.deepEqual(queries[0].where.amenities, { hasEvery: ['parking'] });
  assert.equal(queries[0].include, undefined);
  assert.deepEqual(queries[1].where.id.in, [2]);
});

test('nearby search includes opposite sides of the date line and applies the rounded cutoff', async () => {
  rows = [
    { id: 1, lat: 0, lng: -179.95, amenities: [], images: [] },
    { id: 2, lat: 0, lng: 179.54, amenities: [], images: [] },
    { id: 3, lat: 0.33, lng: -179.85, amenities: [], images: [] },
  ];
  queries.length = 0;
  const out = await listGyms({ userLat: 0, userLng: 179.9 });
  assert.deepEqual(out.map(({ id, distanceKm }) => [id, distanceKm]), [[1, 16.7], [2, 40]]);
  assert.equal(queries[0].where.AND[0].OR.length, 2);
  assert.deepEqual(queries[1].where.id.in, [1, 2]);
});
