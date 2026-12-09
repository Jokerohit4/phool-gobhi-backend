// Glucose readings: validation, idempotent ingest, summary maths and IST day
// bucketing, and the consent gate on POST.
// Run with: node --experimental-test-module-mocks --test
import { test } from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-12-08T10:00:00.000Z'); // 15:30 IST
let stored;
let createManyCalls;
let findManyArgs;
let rawRows = [];
let rawCalls = 0;
let bodyConsent = { granted: true };
let deviceConsent = { granted: true };

const db = {
  $queryRaw: async () => { rawCalls += 1; return rawRows; },
  glucoseReading: {
    createMany: async ({ data, skipDuplicates }) => {
      createManyCalls.push({ data, skipDuplicates });
      let count = 0;
      for (const row of data) {
        const key = row.externalId
          ? `${row.userId}|${row.source}|id:${row.externalId}`
          : `${row.userId}|${row.source}|t:${row.measuredAt.toISOString()}`;
        if (stored.has(key)) continue;
        stored.set(key, row);
        count += 1;
      }
      return { count };
    },
    findMany: async (args) => {
      findManyArgs = args;
      return [...stored.values()]
        .filter((r) => r.userId === args.where.userId)
        .filter((r) => !args.where.measuredAt?.gte || r.measuredAt >= args.where.measuredAt.gte)
        .filter((r) => !args.where.measuredAt?.lte || r.measuredAt <= args.where.measuredAt.lte);
    },
    count: async ({ where }) => [...stored.values()].filter((r) => r.userId === where.userId
      && (!where.source || r.source === where.source)
      && (!where.measuredAt?.gte || r.measuredAt >= where.measuredAt.gte)).length,
    deleteMany: async ({ where }) => {
      let count = 0;
      for (const [k, v] of stored) if (v.userId === where.userId) { stored.delete(k); count += 1; }
      return { count };
    },
  },
};

let svc;
let gate;

test('setup', async (t) => {
  t.mock.module('@prisma/client', { exports: { PrismaClient: class { constructor() { return db; } }, Prisma: {} } });
  t.mock.module('../services/biometricConsentService.js', {
    exports: { getBiometricConsentService: async () => bodyConsent },
  });
  t.mock.module('../services/consentService.js', {
    exports: { getConsentStatusService: async () => deviceConsent },
  });
  svc = await import('../services/glucoseService.js');
  ({ requireGlucoseWriteConsent: gate } = await import('../middleware/requireBiometricConsent.js'));
});

function reset() {
  stored = new Map();
  createManyCalls = [];
  findManyArgs = null;
  rawRows = [];
  rawCalls = 0;
  bodyConsent = { granted: true };
  deviceConsent = { granted: true };
}

const at = (iso, extra = {}) => ({ measuredAt: iso, valueMgDl: 110, source: 'health_connect', ...extra });

// --- validation -------------------------------------------------------------

test('validateReading accepts a normal reading and rounds nothing away', () => {
  assert.equal(svc.validateReading(at('2026-12-08T09:55:00Z', { externalId: 'abc' }), NOW), null);
});

test('validateReading refuses each bad field with a reason', () => {
  const v = (r) => svc.validateReading(r, NOW);
  assert.match(v(null), /object/);
  assert.match(v(at('2026-12-08')), /ISO 8601/);
  assert.match(v(at('not a date')), /ISO 8601/);
  assert.match(v(at('2026-12-08T10:06:00Z')), /future/);
  assert.equal(v(at('2026-12-08T10:04:00Z')), null, 'within the 5 minute skew');
  assert.match(v(at('2026-08-01T00:00:00Z')), /older than 120 days/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: 19.9 }), /between 20 and 600/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: 600.1 }), /between 20 and 600/);
  assert.equal(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: 20 }), null);
  assert.equal(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: 600 }), null);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: '110' }), /number/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), valueMgDl: NaN }), /number/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), source: 'fitbit' }), /source must be one of/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), externalId: 7 }), /externalId/);
  assert.match(v({ ...at('2026-12-08T09:00:00Z'), externalId: 'x'.repeat(129) }), /externalId/);
});

// --- ingest -----------------------------------------------------------------

test('ingest: stores valid rows, reports rejected ones by index', async () => {
  reset();
  const result = await svc.ingestReadingsService(1, [
    at('2026-12-08T09:00:00Z', { externalId: 'a' }),
    { ...at('2026-12-08T09:05:00Z'), valueMgDl: 5 },
    at('2026-12-08T09:10:00Z'),
  ], NOW);
  assert.deepEqual(result, { accepted: 2, duplicates: 0, rejected: [{ index: 1, reason: result.rejected[0].reason }] });
  assert.match(result.rejected[0].reason, /between 20 and 600/);
  assert.equal(createManyCalls.length, 1);
  assert.equal(createManyCalls[0].skipDuplicates, true);
  assert.equal(createManyCalls[0].data[0].externalId, 'a');
  assert.equal(createManyCalls[0].data[1].externalId, null);
  assert.ok(createManyCalls[0].data[0].measuredAt instanceof Date);
});

test('ingest: re-sending the same window is idempotent (id and no-id rows)', async () => {
  reset();
  const batch = [
    at('2026-12-08T09:00:00Z', { externalId: 'a' }),
    at('2026-12-08T09:05:00Z'),
  ];
  assert.equal((await svc.ingestReadingsService(1, batch, NOW)).accepted, 2);
  const again = await svc.ingestReadingsService(1, batch, NOW);
  assert.deepEqual(again, { accepted: 0, duplicates: 2, rejected: [] });
  assert.equal(stored.size, 2);
});

test('ingest: the same reading from two users or two sources is not a duplicate', async () => {
  reset();
  const r = at('2026-12-08T09:00:00Z', { externalId: 'a' });
  await svc.ingestReadingsService(1, [r], NOW);
  assert.equal((await svc.ingestReadingsService(2, [r], NOW)).accepted, 1);
  assert.equal((await svc.ingestReadingsService(1, [{ ...r, source: 'healthkit' }], NOW)).accepted, 1);
});

test('ingest: rounds to one decimal and never writes when everything is rejected', async () => {
  reset();
  await svc.ingestReadingsService(1, [{ ...at('2026-12-08T09:00:00Z'), valueMgDl: 110.26 }], NOW);
  assert.equal(createManyCalls[0].data[0].valueMgDl, 110.3);
  reset();
  const none = await svc.ingestReadingsService(1, [{ ...at('2026-12-08T09:00:00Z'), valueMgDl: 1 }], NOW);
  assert.deepEqual(none.accepted, 0);
  assert.equal(createManyCalls.length, 0);
});

test('ingest: empty, non-array and oversized batches are refused', async () => {
  reset();
  await assert.rejects(svc.ingestReadingsService(1, [], NOW), (e) => e.status === 400);
  await assert.rejects(svc.ingestReadingsService(1, undefined, NOW), (e) => e.status === 400);
  const big = Array.from({ length: 501 }, (_, i) => at('2026-12-08T09:00:00Z', { externalId: `id${i}` }));
  await assert.rejects(svc.ingestReadingsService(1, big, NOW), (e) => e.status === 413);
  const max = Array.from({ length: 500 }, (_, i) => at('2026-12-08T09:00:00Z', { externalId: `id${i}` }));
  assert.equal((await svc.ingestReadingsService(1, max, NOW)).accepted, 500);
});

// --- summary maths ----------------------------------------------------------

const row = (iso, v) => ({ measuredAt: new Date(iso), valueMgDl: v });

test('summary: no data is null, never zero', () => {
  const s = svc.summarizeReadings([], { days: 14 });
  assert.deepEqual(s, {
    days: 14, count: 0, latest: null, averageMgDl: null, timeInRangePct: null,
    range: { lowMgDl: 70, highMgDl: 180 }, belowRangePct: null, aboveRangePct: null, byDay: [],
  });
});

test('summary: time in range, below, above and average (boundaries are in range)', () => {
  const s = svc.summarizeReadings([
    row('2026-12-08T01:00:00Z', 69), // below
    row('2026-12-08T02:00:00Z', 70), // in (boundary)
    row('2026-12-08T03:00:00Z', 100),
    row('2026-12-08T04:00:00Z', 180), // in (boundary)
    row('2026-12-08T05:00:00Z', 181), // above
  ], { days: 7 });
  assert.equal(s.count, 5);
  assert.equal(s.timeInRangePct, 60);
  assert.equal(s.belowRangePct, 20);
  assert.equal(s.aboveRangePct, 20);
  assert.equal(s.averageMgDl, 120);
  assert.deepEqual(s.latest, { measuredAt: '2026-12-08T05:00:00.000Z', valueMgDl: 181, mgDl: 181 });
  assert.equal(s.days, 7);
});

test('summary: percentages round to one decimal and sum sensibly', () => {
  const s = svc.summarizeReadings([row('2026-12-08T01:00:00Z', 100), row('2026-12-08T02:00:00Z', 100), row('2026-12-08T03:00:00Z', 200)], { days: 1 });
  assert.equal(s.timeInRangePct, 66.7);
  assert.equal(s.aboveRangePct, 33.3);
  assert.equal(s.belowRangePct, 0);
});

test('summary: Decimal-like values from the database are handled', () => {
  const s = svc.summarizeReadings([{ measuredAt: new Date('2026-12-08T01:00:00Z'), valueMgDl: { toString: () => '99.5', valueOf: () => 99.5 } }], { days: 1 });
  assert.equal(s.averageMgDl, 99.5);
});

test('summary: days bucket by the IST logging day (starts 04:00 IST), not UTC', () => {
  const s = svc.summarizeReadings([
    row('2026-12-07T18:00:00Z', 100), // 23:30 IST on the 7th  -> day 12-07
    row('2026-12-07T19:00:00Z', 120), // 00:30 IST on the 8th  -> still day 12-07 (before 04:00)
    row('2026-12-07T22:30:00Z', 150), // 04:00 IST on the 8th  -> day 12-08 (boundary)
    row('2026-12-08T09:00:00Z', 200), // 14:30 IST on the 8th  -> day 12-08
  ], { days: 3 });
  assert.deepEqual(s.byDay, [
    { date: '2026-12-07', count: 2, averageMgDl: 110, timeInRangePct: 100 },
    { date: '2026-12-08', count: 2, averageMgDl: 175, timeInRangePct: 50 },
  ]);
});

test('summary service: queries the last N logging days and validates days', async () => {
  reset();
  await svc.ingestReadingsService(1, [at('2026-12-08T09:00:00Z', { externalId: 'a' })], NOW);
  const s = await svc.glucoseSummaryService(1, 14, NOW);
  assert.equal(s.count, 1);
  assert.equal(findManyArgs.where.userId, 1);
  assert.ok(findManyArgs.where.measuredAt.gte instanceof Date);
  const spanDays = (NOW - findManyArgs.where.measuredAt.gte) / 86400000;
  assert.ok(spanDays > 13 && spanDays < 15, `window should be ~14 days, was ${spanDays}`);
  for (const bad of [0, 91, 1.5, NaN, -3]) {
    await assert.rejects(svc.glucoseSummaryService(1, bad, NOW), (e) => e.status === 400, `days=${bad}`);
  }
  assert.equal((await svc.glucoseSummaryService(1, 90, NOW)).days, 90);
  assert.equal((await svc.glucoseSummaryService(1, 1, NOW)).days, 1);
  assert.equal((await svc.glucoseSummaryService(2, 14, NOW)).count, 0, 'another user sees nothing');
});

// --- moment, back-dating --------------------------------------------------

const manual = (iso, extra = {}) => ({ measuredAt: iso, valueMgDl: 95, source: 'manual', ...extra });

test('moment: accepted on manual readings, one of four values', () => {
  for (const m of ['fasting', 'before_meal', 'after_meal', 'bedtime']) {
    assert.equal(svc.validateReading(manual('2026-12-08T09:00:00Z', { moment: m }), NOW), null, m);
  }
  assert.equal(svc.validateReading(manual('2026-12-08T09:00:00Z', { moment: null }), NOW), null);
  assert.match(svc.validateReading(manual('2026-12-08T09:00:00Z', { moment: 'lunch' }), NOW), /moment must be one of/);
});

test('moment: refused on device sources', () => {
  for (const source of ['healthkit', 'health_connect']) {
    assert.match(svc.validateReading(at('2026-12-08T09:00:00Z', { source, moment: 'fasting' }), NOW), /only allowed on typed/);
  }
});

test('moment: stored for manual, null otherwise', async () => {
  reset();
  await svc.ingestReadingsService(1, [manual('2026-12-08T09:00:00Z', { moment: 'fasting' }), manual('2026-12-08T09:30:00Z'), at('2026-12-08T09:40:00Z')], NOW);
  assert.deepEqual(createManyCalls[0].data.map((d) => d.moment), ['fasting', null, null]);
});

test('manual back-dating: up to 14 days, not older, not in the future', () => {
  const v = (iso) => svc.validateReading(manual(iso), NOW);
  assert.equal(v('2026-11-24T10:01:00Z'), null, 'just inside 14 days');
  assert.match(v('2026-11-24T09:59:00Z'), /older than 14 days/);
  assert.equal(v('2026-12-05T06:30:00+05:30'), null, 'a chosen day and time in IST');
  assert.match(v('2026-12-08T10:06:00Z'), /future/);
  assert.equal(v('2026-12-08T10:04:00Z'), null);
  assert.equal(svc.validateReading(at('2026-11-10T00:00:00Z'), NOW), null, 'device sync keeps its 120 day window');
});

test('manual readings keep the 20-600 bounds', () => {
  assert.match(svc.validateReading(manual('2026-12-08T09:00:00Z', { valueMgDl: 19 }), NOW), /between 20 and 600/);
  assert.match(svc.validateReading(manual('2026-12-08T09:00:00Z', { valueMgDl: 601 }), NOW), /between 20 and 600/);
});

test('manual dedup: same instant twice is a duplicate, not an error', async () => {
  reset();
  await svc.ingestReadingsService(1, [manual('2026-12-08T09:00:00Z')], NOW);
  assert.deepEqual(await svc.ingestReadingsService(1, [manual('2026-12-08T09:00:00Z', { moment: 'bedtime' })], NOW), { accepted: 0, duplicates: 1, rejected: [] });
});

// --- trend inputs -----------------------------------------------------------

test('trendFromDayAggregates: no data is null / zero days, 14 null means', () => {
  const t = svc.trendFromDayAggregates([]);
  assert.deepEqual(t, { daysWithData7: 0, lowPct7: null, veryLowPct7: null, dailyMeans: Array(14).fill(null) });
});

test('trendFromDayAggregates: last 7 days only drive daysWithData7 and low percentages', () => {
  const t = svc.trendFromDayAggregates([
    { idx: 0, n: 10, total: 1000, low: 10, veryLow: 10 }, // old, outside the last 7
    { idx: 7, n: 4, total: 400, low: 1, veryLow: 0 },
    { idx: 9, n: 4, total: 480, low: 0, veryLow: 0 },
    { idx: 13, n: 2, total: 100, low: 1, veryLow: 1 },
  ]);
  assert.equal(t.daysWithData7, 3);
  assert.equal(t.lowPct7, 20); // 2 of 10
  assert.equal(t.veryLowPct7, 10); // 1 of 10
  assert.equal(t.dailyMeans.length, 14);
  assert.equal(t.dailyMeans[0], 100);
  assert.equal(t.dailyMeans[7], 100);
  assert.equal(t.dailyMeans[9], 120);
  assert.equal(t.dailyMeans[13], 50);
  assert.equal(t.dailyMeans[1], null);
});

test('summary service: adds trend fields, keeps every existing field, aggregates in SQL', async () => {
  reset();
  await svc.ingestReadingsService(1, [at('2026-12-08T09:00:00Z', { externalId: 'a' })], NOW);
  rawRows = [{ idx: 13, n: 1, total: 110, low: 0, veryLow: 0 }];
  const s = await svc.glucoseSummaryService(1, 14, NOW);
  for (const k of ['days', 'count', 'latest', 'averageMgDl', 'timeInRangePct', 'range', 'belowRangePct', 'aboveRangePct', 'byDay']) {
    assert.ok(k in s, `existing field ${k} kept`);
  }
  assert.equal(rawCalls, 1);
  assert.equal(s.daysWithData7, 1);
  assert.equal(s.lowPct7, 0);
  assert.equal(s.veryLowPct7, 0);
  assert.equal(s.dailyMeans[13], 110);
  assert.deepEqual(s.latest, { measuredAt: '2026-12-08T09:00:00.000Z', valueMgDl: 110, mgDl: 110 });
});

test('summary service: no readings gives null latest and empty trend, not zeros', async () => {
  reset();
  const s = await svc.glucoseSummaryService(1, 14, NOW);
  assert.equal(s.latest, null);
  assert.equal(s.lowPct7, null);
  assert.equal(s.daysWithData7, 0);
});

// --- list: days, source, moment --------------------------------------------

test('list: days defaults to a 14 day window, max 30, source filter validated', async () => {
  reset();
  await svc.ingestReadingsService(1, [manual('2026-12-07T09:00:00Z', { moment: 'fasting' }), at('2026-12-07T09:05:00Z')], NOW);
  const all = await svc.listGlucoseReadingsService(1, { days: '30', source: undefined }, NOW);
  assert.equal(all.length, 2);
  assert.equal(((NOW - findManyArgs.where.measuredAt.gte) / 86400000), 30);
  const onlyManual = await svc.listGlucoseReadingsService(1, { source: 'manual' }, NOW);
  assert.equal(findManyArgs.where.source, 'manual');
  assert.equal(onlyManual[0].moment, 'fasting');
  assert.equal(onlyManual[0].source, 'manual');
  await svc.listGlucoseReadingsService(1, {}, NOW);
  assert.equal(((NOW - findManyArgs.where.measuredAt.gte) / 86400000), 14);
  for (const days of ['0', '31', '1.5', 'x']) {
    await assert.rejects(svc.listGlucoseReadingsService(1, { days }, NOW), (e) => e.status === 400, `days=${days}`);
  }
  await assert.rejects(svc.listGlucoseReadingsService(1, { source: 'fitbit' }, NOW), (e) => e.status === 400);
});

// --- list / delete ----------------------------------------------------------

test('list: window must be ISO and at most 14 days; results are newest first and capped', async () => {
  reset();
  await assert.rejects(svc.listGlucoseReadingsService(1, { from: '2026-12-01', to: '2026-12-02T00:00:00Z' }, NOW), (e) => e.status === 400);
  await assert.rejects(svc.listGlucoseReadingsService(1, { from: '2026-11-01T00:00:00Z', to: '2026-12-08T00:00:00Z' }, NOW), /at most 14 days/);
  await assert.rejects(svc.listGlucoseReadingsService(1, { from: '2026-12-08T00:00:00Z', to: '2026-12-07T00:00:00Z' }, NOW), /not be after/);
  await svc.ingestReadingsService(1, [at('2026-12-08T09:00:00Z', { externalId: 'a' })], NOW);
  const out = await svc.listGlucoseReadingsService(1, { from: '2026-12-08T00:00:00Z', to: '2026-12-08T12:00:00Z' }, NOW);
  assert.deepEqual(out, [{ measuredAt: '2026-12-08T09:00:00.000Z', valueMgDl: 110, source: 'health_connect', moment: null }]);
  assert.equal(findManyArgs.take, 2000);
  assert.deepEqual(findManyArgs.orderBy, { measuredAt: 'desc' });
});

test('delete removes only the caller\'s readings', async () => {
  reset();
  await svc.ingestReadingsService(1, [at('2026-12-08T09:00:00Z', { externalId: 'a' })], NOW);
  await svc.ingestReadingsService(2, [at('2026-12-08T09:00:00Z', { externalId: 'a' })], NOW);
  assert.deepEqual(await svc.deleteGlucoseReadingsService(1), { deleted: 1 });
  assert.equal(stored.size, 1);
});

// --- consent gate -----------------------------------------------------------

async function run(body) {
  const res = {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  let next = false;
  await gate({ userId: 1, body }, res, () => { next = true; });
  return { res, next };
}

test('consent gate: device readings need device-access consent', async () => {
  reset();
  deviceConsent = { granted: false };
  const { res, next } = await run({ readings: [at('2026-12-08T09:00:00Z')] });
  assert.equal(next, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'HEALTH_CONSENT_REQUIRED');
  deviceConsent = { granted: true };
  assert.equal((await run({ readings: [at('2026-12-08T09:00:00Z')] })).next, true);
});

test('consent gate: typed readings need body-numbers consent, with its own codes', async () => {
  reset();
  bodyConsent = { granted: false };
  let out = await run({ readings: [at('2026-12-08T09:00:00Z', { source: 'manual' })] });
  assert.equal(out.res.statusCode, 403);
  assert.equal(out.res.body.code, 'BIOMETRIC_CONSENT_REQUIRED');
  bodyConsent = { granted: false, needsReconsent: true, policyVersion: 'v2' };
  out = await run({ readings: [at('2026-12-08T09:00:00Z', { source: 'manual' })] });
  assert.equal(out.res.body.code, 'BIOMETRIC_CONSENT_OUTDATED');
  bodyConsent = { granted: true };
  assert.equal((await run({ readings: [at('2026-12-08T09:00:00Z', { source: 'manual' })] })).next, true);
});

test('consent gate: a mixed batch needs both consents', async () => {
  reset();
  const mixed = { readings: [at('2026-12-08T09:00:00Z', { source: 'manual' }), at('2026-12-08T09:05:00Z')] };
  deviceConsent = { granted: false };
  assert.equal((await run(mixed)).res.body.code, 'HEALTH_CONSENT_REQUIRED');
  deviceConsent = { granted: true };
  bodyConsent = { granted: false };
  assert.equal((await run(mixed)).res.body.code, 'BIOMETRIC_CONSENT_REQUIRED');
});

test('consent gate: an empty or missing body is left to the controller', async () => {
  reset();
  deviceConsent = { granted: false };
  bodyConsent = { granted: false };
  assert.equal((await run({})).next, true);
  assert.equal((await run({ readings: [] })).next, true);
});

test('consent gate fails closed when the lookup throws', async () => {
  reset();
  bodyConsent = { get granted() { throw new Error('db down'); } };
  const out = await run({ readings: [at('2026-12-08T09:00:00Z', { source: 'manual' })] });
  assert.equal(out.next, false);
  assert.equal(out.res.statusCode, 503);
});

// --- internal usage counts (wallet-service supply tracking) -----------------

function fakeRes() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('usage counts: only typed readings, only since the date, never values', async () => {
  reset();
  const row = (userId, source, measuredAt) => ({ userId, source, measuredAt: new Date(measuredAt), valueMgDl: 123 });
  [
    row(7, 'manual', '2026-12-07T09:00:00Z'), row(7, 'manual', '2026-12-01T09:00:00Z'), row(7, 'manual', '2026-11-01T09:00:00Z'),
    row(7, 'health_connect', '2026-12-07T09:30:00Z'), row(8, 'manual', '2026-12-07T09:00:00Z'),
  ].forEach((r, i) => stored.set(String(i), r));
  const counts = await svc.glucoseUsageCountsService(7, new Date('2026-11-15T00:00:00Z'), NOW);
  assert.deepEqual(counts, { sinceCount: 2, last14dCount: 2 });
  assert.deepEqual(await svc.glucoseUsageCountsService(7, new Date('2026-12-05T00:00:00Z'), NOW), { sinceCount: 1, last14dCount: 2 });
  assert.deepEqual(await svc.glucoseUsageCountsService(9, new Date('2026-01-01T00:00:00Z'), NOW), { sinceCount: 0, last14dCount: 0 });
});

test('usage counts endpoint validates the user and the date and returns counts only', async () => {
  reset();
  const { usageCountsInternal } = await import('../controllers/glucoseController.js');
  const call = async (userId, since) => { const res = fakeRes(); await usageCountsInternal({ params: { userId }, query: { since } }, res); return res; };
  for (const bad of [['abc', '2026-12-01T00:00:00Z'], ['0', '2026-12-01T00:00:00Z'], ['99999999999', '2026-12-01T00:00:00Z'], ['7', undefined], ['7', '2026-12-01'], ['7', 'nope']]) {
    assert.equal((await call(...bad)).statusCode, 400, JSON.stringify(bad));
  }
  stored.set('a', { userId: 7, source: 'manual', measuredAt: new Date(), valueMgDl: 150 });
  const ok = await call('7', '2020-01-01T00:00:00Z');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(Object.keys(ok.body.data).sort(), ['last14dCount', 'sinceCount']);
});
