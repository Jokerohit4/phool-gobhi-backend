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

test('it is off unless explicitly enabled for the environment', () => {
  assert.equal(svc.defaultBasicConsentEnabled({}), false);
  assert.equal(svc.defaultBasicConsentEnabled({ COACH_BASIC_DEFAULT_ON: 'false', NODE_ENV: 'development' }), false);
  assert.equal(svc.defaultBasicConsentEnabled(ON), true);
  assert.equal(svc.defaultBasicConsentEnabled({ COACH_BASIC_DEFAULT_ON: 'true', NODE_ENV: 'production' }), true);
});

test('a user who was never asked gets basic recorded as a default, not as agreement to the copy', async () => {
  rows.clear();
  assert.equal(await svc.ensureDefaultBasicConsent(1, ON), true);
  const row = rows.get(1);
  assert.deepEqual(row.scopes, ['basic']);
  assert.equal(row.policyVersions.basic, 'default');
  assert.notEqual(row.policyVersions.basic, svc.COACH_POLICY_VERSION, 'never claims the user saw the copy');
  assert.equal(await svc.ensureDefaultBasicConsent(1, ON), false, 'idempotent');
});

test('nothing is created when it is off', async () => {
  rows.clear();
  assert.equal(await svc.ensureDefaultBasicConsent(2, {}), false);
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

test('the manifest enables it only for the health service', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const m = JSON.parse(readFileSync(join(here, '../../../deploy/services.json'), 'utf8'));
  for (const [name, svcDef] of Object.entries(m.services)) {
    for (const cfg of Object.values(svcDef.env ?? {})) {
      const v = cfg.plain?.COACH_BASIC_DEFAULT_ON;
      if (name === 'health-service') assert.equal(v, 'true');
      else assert.equal(v, undefined, name);
    }
  }
});
