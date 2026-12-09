// Automatic glucose readings (CGM / glucometer data the phone syncs from Health
// Connect or HealthKit, plus typed readings).
//
// Numbers only. Nothing here says a reading is "high" or "low" or what to do
// about it: the summary reports the share of readings inside, below and above a
// fixed reference range, and that is all. Interpretation belongs to a clinician.
//
// Not BiometricEntry: that table is one value per metric per day, and a CGM
// produces a reading every few minutes.
import prisma from '../db/prisma.js';
import { isoDayIST, loggingDayStart, shiftDay } from '../utils/sessionDay.js';

export const GLUCOSE_SOURCES = ['healthkit', 'health_connect', 'manual'];
export const GLUCOSE_BOUNDS = { min: 20, max: 600 };
// The reference range the percentages are measured against (mg/dL).
export const GLUCOSE_RANGE = { lowMgDl: 70, highMgDl: 180 };
export const MAX_BATCH = 500;
export const MAX_AGE_DAYS = 120;
// A typed reading may be back-dated, but only this far.
export const MANUAL_MAX_AGE_DAYS = 14;
export const GLUCOSE_MOMENTS = ['fasting', 'before_meal', 'after_meal', 'bedtime'];
export const LOW_MGDL = 70;
export const VERY_LOW_MGDL = 54;
export const DEFAULT_LIST_DAYS = 14;
export const MAX_LIST_DAYS = 30;
export const FUTURE_SKEW_MS = 5 * 60 * 1000;
export const DEFAULT_SUMMARY_DAYS = 14;
export const MAX_SUMMARY_DAYS = 90;
export const MAX_READ_SPAN_DAYS = 14;
export const READ_LIMIT = 2000;

const DAY_MS = 86400000;
const TREND_DAYS = 14;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

const bad = (message, status = 400) => Object.assign(new Error(message), { status, error: message });
const round1 = (n) => Math.round(n * 10) / 10;

// A bare YYYY-MM-DD would be read as UTC midnight and silently shift the day for
// an IST user, so an instant must carry a time (and should carry an offset).
export function parseInstant(value) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/// The reason one reading is refused, or null when it is fine.
export function validateReading(reading, now = new Date()) {
  if (!reading || typeof reading !== 'object' || Array.isArray(reading)) return 'reading must be an object';
  const at = parseInstant(reading.measuredAt);
  if (!at) return 'measuredAt must be an ISO 8601 date-time';
  if (at.getTime() > now.getTime() + FUTURE_SKEW_MS) return 'measuredAt is in the future';
  if (at.getTime() < now.getTime() - MAX_AGE_DAYS * DAY_MS) return `measuredAt is older than ${MAX_AGE_DAYS} days`;
  if (reading.source === 'manual' && at.getTime() < now.getTime() - MANUAL_MAX_AGE_DAYS * DAY_MS) {
    return `measuredAt is older than ${MANUAL_MAX_AGE_DAYS} days for a typed reading`;
  }
  const value = reading.valueMgDl;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'valueMgDl must be a number';
  if (value < GLUCOSE_BOUNDS.min || value > GLUCOSE_BOUNDS.max) {
    return `valueMgDl must be between ${GLUCOSE_BOUNDS.min} and ${GLUCOSE_BOUNDS.max} mg/dL`;
  }
  if (!GLUCOSE_SOURCES.includes(reading.source)) return `source must be one of: ${GLUCOSE_SOURCES.join(', ')}`;
  const id = reading.externalId;
  if (id !== undefined && id !== null && (typeof id !== 'string' || id.length < 1 || id.length > 128)) {
    return 'externalId must be a string of 1 to 128 characters';
  }
  const moment = reading.moment;
  if (moment !== undefined && moment !== null) {
    if (reading.source !== 'manual') return 'moment is only allowed on typed (manual) readings';
    if (!GLUCOSE_MOMENTS.includes(moment)) return `moment must be one of: ${GLUCOSE_MOMENTS.join(', ')}`;
  }
  return null;
}

/// Stores a batch idempotently: a reading already held (same platform id, or
/// same source + instant when there is no id) is counted as a duplicate, never
/// written twice and never an error, so the app can re-send a window freely.
export async function ingestReadingsService(userId, readings, now = new Date()) {
  if (!Array.isArray(readings) || readings.length === 0) throw bad('readings must be a non-empty array');
  if (readings.length > MAX_BATCH) throw bad(`at most ${MAX_BATCH} readings per request`, 413);

  const rejected = [];
  const rows = [];
  readings.forEach((reading, index) => {
    const reason = validateReading(reading, now);
    if (reason) {
      rejected.push({ index, reason });
      return;
    }
    rows.push({
      userId,
      measuredAt: parseInstant(reading.measuredAt),
      valueMgDl: round1(reading.valueMgDl),
      source: reading.source,
      externalId: reading.externalId ?? null,
      moment: reading.moment ?? null,
    });
  });

  let accepted = 0;
  if (rows.length > 0) {
    // ON CONFLICT DO NOTHING covers both unique indexes, including the partial one.
    const result = await prisma.glucoseReading.createMany({ data: rows, skipDuplicates: true });
    accepted = result.count;
  }
  return { accepted, duplicates: rows.length - accepted, rejected };
}

/// Pure: the summary of readings already fetched. Percentages are the share of
/// READINGS (not wall-clock time), which equals time in range for a sensor that
/// samples evenly.
export function summarizeReadings(rows, { days }) {
  const range = { ...GLUCOSE_RANGE };
  if (rows.length === 0) {
    return {
      days, count: 0, latest: null, averageMgDl: null, timeInRangePct: null, range,
      belowRangePct: null, aboveRangePct: null, byDay: [],
    };
  }
  const stats = (list) => {
    const values = list.map((r) => Number(r.valueMgDl));
    const pct = (n) => round1((n / values.length) * 100);
    const below = values.filter((v) => v < range.lowMgDl).length;
    const above = values.filter((v) => v > range.highMgDl).length;
    return {
      count: values.length,
      averageMgDl: round1(values.reduce((a, b) => a + b, 0) / values.length),
      timeInRangePct: pct(values.length - below - above),
      belowRangePct: pct(below),
      aboveRangePct: pct(above),
    };
  };
  const overall = stats(rows);
  const latest = rows.reduce((a, b) => (new Date(b.measuredAt) > new Date(a.measuredAt) ? b : a));
  const byDate = new Map();
  for (const row of rows) {
    const date = isoDayIST(row.measuredAt);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(row);
  }
  const byDay = [...byDate.keys()].sort().map((date) => {
    const s = stats(byDate.get(date));
    return { date, count: s.count, averageMgDl: s.averageMgDl, timeInRangePct: s.timeInRangePct };
  });
  return {
    days,
    count: overall.count,
    // mgDl duplicates valueMgDl: the trend card reads latest.mgDl, older clients valueMgDl.
    latest: {
      measuredAt: new Date(latest.measuredAt).toISOString(),
      valueMgDl: Number(latest.valueMgDl),
      mgDl: Number(latest.valueMgDl),
    },
    averageMgDl: overall.averageMgDl,
    timeInRangePct: overall.timeInRangePct,
    range,
    belowRangePct: overall.belowRangePct,
    aboveRangePct: overall.aboveRangePct,
    byDay,
  };
}

/// The last `days` logging days, today included (same day rule as the rest of
/// the service, so a late-night reading lands on the day the person is living).
export async function glucoseSummaryService(userId, days = DEFAULT_SUMMARY_DAYS, now = new Date()) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_SUMMARY_DAYS) {
    throw bad(`days must be a whole number from 1 to ${MAX_SUMMARY_DAYS}`);
  }
  const since = loggingDayStart(shiftDay(isoDayIST(now), -(days - 1)));
  const rows = await prisma.glucoseReading.findMany({
    where: { userId, measuredAt: { gte: since, lte: now } },
    select: { measuredAt: true, valueMgDl: true },
    orderBy: { measuredAt: 'asc' },
  });
  const summary = summarizeReadings(rows, { days });
  return { ...summary, ...(await trendInputs(userId, now)) };
}

/// The fields the CGM trend card needs, aggregated by the database so no
/// per-minute rows are loaded. Always the last 7 / 14 logging days, whatever
/// `days` the caller asked for.
async function trendInputs(userId, now) {
  const since = loggingDayStart(shiftDay(isoDayIST(now), -(TREND_DAYS - 1)));
  const rows = await prisma.$queryRaw`
    SELECT floor(extract(epoch FROM ("measuredAt" - ${since}::timestamptz)) / 86400)::int AS "idx",
           count(*)::int AS "n",
           sum("valueMgDl")::float8 AS "total",
           count(*) FILTER (WHERE "valueMgDl" < ${LOW_MGDL})::int AS "low",
           count(*) FILTER (WHERE "valueMgDl" < ${VERY_LOW_MGDL})::int AS "veryLow"
    FROM "health"."GlucoseReading"
    WHERE "userId" = ${userId} AND "measuredAt" >= ${since}::timestamptz AND "measuredAt" <= ${now}::timestamptz
    GROUP BY 1`;
  return trendFromDayAggregates(rows);
}

/// Pure: day aggregates (idx 0 = oldest of the 14 days) to the trend fields.
export function trendFromDayAggregates(rows) {
  const byIdx = new Map(rows.map((r) => [Number(r.idx), r]));
  const dailyMeans = Array.from({ length: TREND_DAYS }, (_, i) => {
    const r = byIdx.get(i);
    return r && Number(r.n) > 0 ? round1(Number(r.total) / Number(r.n)) : null;
  });
  let n = 0;
  let low = 0;
  let veryLow = 0;
  let daysWithData7 = 0;
  for (let i = TREND_DAYS - 7; i < TREND_DAYS; i += 1) {
    const r = byIdx.get(i);
    if (!r || Number(r.n) === 0) continue;
    daysWithData7 += 1;
    n += Number(r.n);
    low += Number(r.low);
    veryLow += Number(r.veryLow);
  }
  return {
    daysWithData7,
    lowPct7: n === 0 ? null : round1((low / n) * 100),
    veryLowPct7: n === 0 ? null : round1((veryLow / n) * 100),
    dailyMeans,
  };
}

/// Raw readings, newest first. Either an explicit from/to window (at most
/// MAX_READ_SPAN_DAYS) or the last `days` (default 14, max 30). Optional
/// `source` filter.
export async function listGlucoseReadingsService(userId, { from, to, days, source } = {}, now = new Date()) {
  if (source !== undefined && !GLUCOSE_SOURCES.includes(source)) {
    throw bad(`source must be one of: ${GLUCOSE_SOURCES.join(', ')}`);
  }
  let start;
  let end;
  if (from === undefined && to === undefined && days !== undefined) {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_DAYS) throw bad(`days must be a whole number from 1 to ${MAX_LIST_DAYS}`);
    end = now;
    start = new Date(now.getTime() - n * DAY_MS);
  } else {
    end = to === undefined ? now : parseInstant(to);
    if (!end) throw bad('to must be an ISO 8601 date-time');
    start = from === undefined ? new Date(end.getTime() - DEFAULT_LIST_DAYS * DAY_MS) : parseInstant(from);
    if (!start) throw bad('from must be an ISO 8601 date-time');
    if (start > end) throw bad('from must not be after to');
    if (end.getTime() - start.getTime() > MAX_READ_SPAN_DAYS * DAY_MS) {
      throw bad(`the window may span at most ${MAX_READ_SPAN_DAYS} days`);
    }
  }
  const rows = await prisma.glucoseReading.findMany({
    where: { userId, measuredAt: { gte: start, lte: end }, ...(source ? { source } : {}) },
    orderBy: { measuredAt: 'desc' },
    take: READ_LIMIT,
  });
  return rows.map((r) => ({
    measuredAt: new Date(r.measuredAt).toISOString(),
    valueMgDl: Number(r.valueMgDl),
    source: r.source,
    moment: r.moment ?? null,
  }));
}

/// Everything this person has stored; used when they withdraw consent.
// Counts of typed (manual) readings, for wallet-service's supply tracking: how
// many since a shipment arrived and how many in the last 14 days. Counts only;
// no reading value ever leaves this service through this path.
export const USAGE_RECENT_DAYS = 14;
export async function glucoseUsageCountsService(userId, since, now = new Date()) {
  const recentFrom = new Date(now.getTime() - USAGE_RECENT_DAYS * 24 * 60 * 60 * 1000);
  const [sinceCount, last14dCount] = await Promise.all([
    prisma.glucoseReading.count({ where: { userId, source: 'manual', measuredAt: { gte: since } } }),
    prisma.glucoseReading.count({ where: { userId, source: 'manual', measuredAt: { gte: recentFrom } } }),
  ]);
  return { sinceCount, last14dCount };
}

export async function deleteGlucoseReadingsService(userId) {
  const result = await prisma.glucoseReading.deleteMany({ where: { userId } });
  return { deleted: result.count };
}
