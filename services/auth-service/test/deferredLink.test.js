import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanIp, hashIp, journeyFromCandidates, recordDeferredLink, claimDeferredLink,
  DEFERRED_TTL_MS,
} from '../services/deferredLinkService.js';

// A tiny in-memory stand-in for the one table the service touches.
function fakeDb() {
  const rows = [];
  let id = 0;
  return {
    rows,
    deferredLink: {
      deleteMany: async ({ where }) => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].createdAt < where.createdAt.lt) rows.splice(i, 1);
        return { count: before - rows.length };
      },
      create: async ({ data }) => { rows.push({ id: ++id, claimedAt: null, ...data }); },
      findMany: async ({ where }) => rows
        .filter((r) => r.ipHash === where.ipHash && r.platform === where.platform
          && r.claimedAt === null && r.createdAt >= where.createdAt.gte)
        .sort((a, b) => b.createdAt - a.createdAt),
      updateMany: async ({ where, data }) => {
        for (const r of rows) if (where.id.in.includes(r.id)) Object.assign(r, data);
      },
    },
  };
}

const now = new Date('2026-12-13T10:00:00Z');
const ago = (ms) => new Date(now.getTime() - ms);

test('only plain IP literals are accepted', () => {
  assert.equal(cleanIp(' 203.0.113.9 '), '203.0.113.9');
  assert.equal(cleanIp('2001:db8::1'), '2001:db8::1');
  assert.equal(cleanIp('evil; drop table'), null);
  assert.equal(cleanIp(''), null);
  assert.equal(cleanIp(undefined), null);
});

test('the stored value is a hash, not the address', () => {
  const hash = hashIp('203.0.113.9');
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(!hash.includes('203'));
  assert.notEqual(hash, hashIp('203.0.113.10'));
});

test('unknown journeys, platforms and addresses are not recorded', async () => {
  const db = fakeDb();
  for (const bad of [
    { journey: 'nope', platform: 'android', clientIp: '203.0.113.9' },
    { journey: 'weight', platform: 'desktop', clientIp: '203.0.113.9' },
    { journey: 'weight', platform: 'android', clientIp: 'x y' },
  ]) {
    assert.deepEqual(await recordDeferredLink(bad, db, now), { recorded: false });
  }
  assert.equal(db.rows.length, 0);
});

test('a recorded journey is claimed once, by the same address and platform', async () => {
  const db = fakeDb();
  await recordDeferredLink({ journey: 'weight', platform: 'android', clientIp: '203.0.113.9' }, db, ago(60 * 60 * 1000));
  assert.deepEqual(await claimDeferredLink({ platform: 'ios', clientIp: '203.0.113.9' }, db, now), { journey: null });
  assert.deepEqual(await claimDeferredLink({ platform: 'android', clientIp: '198.51.100.1' }, db, now), { journey: null });
  assert.deepEqual(await claimDeferredLink({ platform: 'android', clientIp: '203.0.113.9' }, db, now), { journey: 'weight' });
  assert.deepEqual(await claimDeferredLink({ platform: 'android', clientIp: '203.0.113.9' }, db, now), { journey: null });
});

test('two different journeys from one address are ambiguous, and are used up', async () => {
  const db = fakeDb();
  await recordDeferredLink({ journey: 'weight', platform: 'ios', clientIp: '203.0.113.9' }, db, ago(1000));
  await recordDeferredLink({ journey: 'build-muscle', platform: 'ios', clientIp: '203.0.113.9' }, db, ago(500));
  assert.deepEqual(await claimDeferredLink({ platform: 'ios', clientIp: '203.0.113.9' }, db, now), { journey: null });
  assert.deepEqual(await claimDeferredLink({ platform: 'ios', clientIp: '203.0.113.9' }, db, now), { journey: null });
  assert.equal(journeyFromCandidates([{ journey: 'weight' }, { journey: 'weight' }]), 'weight');
});

test('an old intent is neither matched nor kept', async () => {
  const db = fakeDb();
  await recordDeferredLink({ journey: 'weight', platform: 'android', clientIp: '203.0.113.9' }, db, ago(DEFERRED_TTL_MS + 1000));
  assert.deepEqual(await claimDeferredLink({ platform: 'android', clientIp: '203.0.113.9' }, db, now), { journey: null });
  await recordDeferredLink({ journey: 'general', platform: 'android', clientIp: '198.51.100.1' }, db, now);
  assert.equal(db.rows.length, 1, 'recording clears expired rows');
});
