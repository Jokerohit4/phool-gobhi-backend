// The attendance-SaaS monthly bill (authService.countGymJoinedUsersByMonthService)
// counts people joining a gym, not GymLink rows. Persona switching makes
// leave/rejoin cheap, so a member who leaves and comes back must not bill the
// gym twice. Run with: node --experimental-test-module-mocks --test
import { test } from 'node:test';
import assert from 'node:assert/strict';

let links = [];

function inRange(value, cond) {
  if (!cond) return true;
  if (value == null) return false;
  if (cond.gte && value < cond.gte) return false;
  if (cond.lt && value >= cond.lt) return false;
  return true;
}
function matches(where, row) {
  if (where.gymId?.in && !where.gymId.in.includes(row.gymId)) return false;
  if (where.userId?.in && !where.userId.in.includes(row.userId)) return false;
  if (where.source && where.source !== row.source) return false;
  const dates = ['linkedAt', 'removedAt', 'firstVerifiedCheckinAt', 'approvedAt'];
  return dates.every((field) => inRange(row[field], where[field]))
    && (!where.OR || where.OR.some((clause) => matches(clause, row)));
}

let countGymJoinedUsersByMonthService;

test('setup: mock prisma, import authService once', async (t) => {
  t.mock.module('@prisma/client', {
    exports: {
      PrismaClient: class {
        constructor() {
          this.gymLink = { findMany: async ({ where }) => links.filter((l) => matches(where, l)).map((l) => ({ ...l })) };
        }
      },
      Prisma: {},
    },
  });
  ({ countGymJoinedUsersByMonthService } = await import('../services/authService.js'));
});

const qr = (userId, linkedAt, extra = {}) => ({ userId, gymId: 7, source: 'gym_qr', linkedAt: new Date(linkedAt), firstVerifiedCheckinAt: null, removedAt: null, ...extra });

test('one new member is one join', async () => {
  links = [qr(1, '2026-10-05T06:00:00Z')];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), { 7: 1 });
});

test('leaving and rejoining in the same month bills once', async () => {
  links = [
    qr(1, '2026-10-05T06:00:00Z', { removedAt: new Date('2026-10-10T06:00:00Z') }),
    qr(1, '2026-10-20T06:00:00Z'),
  ];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), { 7: 1 });
});

test('rejoining early next month after leaving is not a new join', async () => {
  links = [
    qr(1, '2026-10-20T06:00:00Z', { removedAt: new Date('2026-10-28T06:00:00Z') }),
    qr(1, '2026-11-03T06:00:00Z'),
  ];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-11'), {});
});

test('coming back months later is a new join', async () => {
  links = [
    qr(1, '2026-06-01T06:00:00Z', { removedAt: new Date('2026-07-01T06:00:00Z') }),
    qr(1, '2026-11-03T06:00:00Z'),
  ];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-11'), { 7: 1 });
});

test('a long membership that ended six days before rejoining is within grace', async () => {
  links = [
    qr(1, '2026-06-01T06:00:00Z', { removedAt: new Date('2026-10-28T06:00:00Z') }),
    qr(1, '2026-11-03T06:00:00Z'),
  ];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-11'), {});
});

test('self-link qualification by age falls on the IST month boundary', async () => {
  links = [qr(1, '2026-10-24T18:30:00Z', {
    source: 'self',
    firstVerifiedCheckinAt: new Date('2026-10-25T06:00:00Z'),
    approvedAt: new Date('2026-10-26T06:00:00Z'),
  })];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), {});
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-11'), { 7: 1 });
});

test('two different people are two joins', async () => {
  links = [qr(1, '2026-10-05T06:00:00Z'), qr(2, '2026-10-06T06:00:00Z')];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), { 7: 2 });
});

test('a booked visit never bills an unapproved membership request', async () => {
  links = [qr(1, '2026-10-01T06:00:00Z', {
    source: 'self', firstVerifiedCheckinAt: new Date('2026-10-10T06:00:00Z'), approvedAt: null,
  })];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), {});
});

test('a request qualifies only after gym approval, even when a booked visit was earlier', async () => {
  links = [qr(1, '2026-10-01T06:00:00Z', {
    source: 'self', firstVerifiedCheckinAt: new Date('2026-10-10T06:00:00Z'), approvedAt: new Date('2026-11-05T06:00:00Z'),
  })];
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-10'), {});
  assert.deepEqual(await countGymJoinedUsersByMonthService([7], '2026-11'), { 7: 1 });
});
