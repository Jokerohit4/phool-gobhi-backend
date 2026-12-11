import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const rows = new Map();
const calls = { create: 0 };
mock.module('../db/prisma.js', {
  defaultExport: {
    coachConsent: {
      findUnique: async ({ where }) => rows.get(where.userId) ?? null,
      create: async ({ data }) => { calls.create++; if (rows.has(data.userId)) throw Object.assign(new Error('dup'), { code: 'P2002' }); rows.set(data.userId, data); return data; },
      upsert: async () => ({}),
    },
  },
});
mock.module('../services/plan/rebuildPlan.js', { namedExports: { rebuildPlan: async () => {} } });

const svc = await import('../services/coachConsentService.js');
const ON = { COACH_BASIC_DEFAULT_ON: 'true', NODE_ENV: 'development' };

test('it is off unless explicitly enabled, and never in production', () => {
  assert.equal(svc.defaultBasicConsentEnabled({}), false);
  assert.equal(svc.defaultBasicConsentEnabled({ COACH_BASIC_DEFAULT_ON: 'false', NODE_ENV: 'development' }), false);
  assert.equal(svc.defaultBasicConsentEnabled({ COACH_BASIC_DEFAULT_ON: 'true', NODE_ENV: 'production' }), false);
  assert.equal(svc.defaultBasicConsentEnabled(ON), true);
});

test('a user who was never asked gets basic recorded with the current policy version', async () => {
  rows.clear();
  assert.equal(await svc.ensureDefaultBasicConsent(1, ON), true);
  const row = rows.get(1);
  assert.deepEqual(row.scopes, ['basic']);
  assert.equal(row.policyVersions.basic, svc.COACH_POLICY_VERSION);
  assert.equal(await svc.ensureDefaultBasicConsent(1, ON), false, 'idempotent');
});

test('nothing is created when it is off or in production', async () => {
  rows.clear();
  assert.equal(await svc.ensureDefaultBasicConsent(2, {}), false);
  assert.equal(await svc.ensureDefaultBasicConsent(2, { COACH_BASIC_DEFAULT_ON: 'true', NODE_ENV: 'production' }), false);
  assert.equal(rows.size, 0);
});

test('a row the user already has, even revoked, is never overridden', async () => {
  rows.clear();
  rows.set(3, { userId: 3, scopes: [], revokedAt: new Date() });
  assert.equal(await svc.ensureDefaultBasicConsent(3, ON), false);
  assert.deepEqual(rows.get(3).scopes, []);
});

test('a concurrent create is treated as already done', async () => {
  rows.clear();
  const before = calls.create;
  const real = rows.get.bind(rows);
  // First read says "no row", but the row appears before our create.
  let first = true;
  rows.get = (k) => { if (first) { first = false; rows.set(9, { userId: 9, scopes: ['basic'] }); return undefined; } return real(k); };
  assert.equal(await svc.ensureDefaultBasicConsent(9, ON), false);
  rows.get = real;
  assert.ok(calls.create > before);
});

test('the default policy version matches the coach consent version', async () => {
  const d = await import('../services/coachConsentDefault.js');
  assert.equal(d.DEFAULT_POLICY_VERSION, svc.COACH_POLICY_VERSION);
});

test('only the dev manifest turns it on', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const m = JSON.parse(readFileSync(join(here, '../../../deploy/services.json'), 'utf8'));
  for (const [name, svcDef] of Object.entries(m.services)) {
    for (const [env, cfg] of Object.entries(svcDef.env ?? {})) {
      const v = cfg.plain?.COACH_BASIC_DEFAULT_ON;
      if (env === 'prod') assert.equal(v, undefined, `${name} prod must not set it`);
      if (env === 'dev' && name !== 'health-service') assert.equal(v, undefined, name);
    }
  }
  assert.equal(m.services['health-service'].env.dev.plain.COACH_BASIC_DEFAULT_ON, 'true');
});
