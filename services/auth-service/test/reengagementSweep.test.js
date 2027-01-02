import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let sweep;
let users;
let send;
let sent;

function matches(user, where) {
  return Object.entries(where).every(([field, condition]) => {
    if (field === 'OR') return condition.some((clause) => matches(user, clause));
    const value = user[field];
    if (condition instanceof Date) return value?.getTime() === condition.getTime();
    if (condition?.lt) return value != null && value < condition.lt;
    if (condition?.in) return condition.in.includes(value);
    if (condition && typeof condition === 'object' && 'not' in condition) return value !== condition.not;
    return value === condition;
  });
}

beforeEach((t) => {
  users = [{
    id: 1,
    linkedGymId: 7,
    createdAt: new Date('2026-01-01'),
    fcmToken: 'token-one',
    isActive: true,
    archivedAt: null,
    reengagementClaimedAt: null,
    reengagementNudgedAt: null,
  }];
  sent = [];
  send = async () => 'sent';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
});

test('setup: mock the database and push provider', async (t) => {
  t.mock.module(new URL('../db/prisma.js', import.meta.url).href, {
    exports: { default: { user: {
      findMany: async ({ where }) => users.filter((user) => matches(user, where)).map((user) => ({ ...user })),
      updateMany: async ({ where, data }) => {
        const matchesWhere = users.filter((user) => matches(user, where));
        for (const user of matchesWhere) Object.assign(user, data);
        return { count: matchesWhere.length };
      },
    } } },
  });
  t.mock.module(new URL('../utils/notifyUser.js', import.meta.url).href, {
    exports: { notifyUser: async (token) => {
      sent.push(token);
      return send();
    } },
  });
  t.mock.module(new URL('../utils/googleIdToken.js', import.meta.url).href, {
    exports: { googleIdTokenHeader: async () => ({}) },
  });
  ({ runAttendanceSaasReengagementSweepService: sweep } = await import('../services/authService.js'));
});

test('overlapping sweeps claim before sending and mark only accepted sends as resolved', async () => {
  let finishPush;
  const push = new Promise((resolve) => { finishPush = resolve; });
  let startPush;
  const started = new Promise((resolve) => { startPush = resolve; });
  send = () => {
    startPush();
    return push;
  };
  const first = sweep();
  await started;
  assert.ok(users[0].reengagementClaimedAt instanceof Date);
  assert.equal(users[0].reengagementNudgedAt, null);
  assert.equal((await sweep()).nudged, 0);
  finishPush('sent');
  assert.equal((await first).nudged, 1);
  assert.deepEqual(sent, ['token-one']);
  assert.ok(users[0].reengagementNudgedAt instanceof Date);
  assert.equal(users[0].reengagementClaimedAt, null);
});

test('a failed send can be retried, and tokenless users stay eligible after registering a token', async () => {
  users.push({ ...users[0], id: 2, fcmToken: '' });
  send = async () => 'failed';
  assert.deepEqual(await sweep(), { candidates: 1, nudged: 0, alreadyActive: 0, failed: 1 });
  assert.ok(users.every((user) => user.reengagementNudgedAt === null && user.reengagementClaimedAt === null));
  users[1].fcmToken = 'token-two';
  send = async () => 'sent';
  assert.equal((await sweep()).nudged, 2);
});

test('a failed activity lookup is retried and leaves users untouched if it stays down', async () => {
  let attempts = 0;
  globalThis.fetch.mock.mockImplementation(async (url) => {
    if (url.includes('has-completed-batch')) {
      attempts++;
      return new Response(null, { status: 503 });
    }
    return Response.json({ data: [] });
  });
  await assert.rejects(sweep(), /Activity lookup failed/);
  assert.equal(attempts, 2);
  assert.deepEqual(sent, []);
  assert.equal(users[0].reengagementClaimedAt, null);
  assert.equal(users[0].reengagementNudgedAt, null);
});
