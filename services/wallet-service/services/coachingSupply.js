// Supply tracking for shipped products: how long what a customer received will
// last, and a reminder before it runs out.
//
// A product's usage comes from the add-on at purchase time and is frozen on the
// shipment (`details.usage`). Two modes:
//   days: one unit lasts `days` days from delivery (a CGM sensor, a supplement).
//   logs: one unit is used up by `uses` logged readings (a pack of test strips).
// The core below is pure (rows and counts in, supplies out); only the two
// functions at the bottom touch the database or another service.
import axios from 'axios';
import prisma from '../db/prisma.js';
import { googleIdTokenHeader } from '../utils/googleIdToken.js';
import { notifyCustomer } from '../utils/notifyCustomer.js';
import { warnFailure } from '../utils/logger.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SHIPMENT_KINDS = Object.freeze(['GLUCOMETER_ADDON', 'GLUCOMETER_STRIPS_ADDON', 'PRODUCT_ADDON']);
const DEFAULT_LEAD_DAYS = 5;
const RECENT_DAYS = 14;

const deliveredAt = row => new Date(row.details?.deliveredAt ?? row.updatedAt ?? row.createdAt);
const quantityOf = row => (Number.isSafeInteger(row.details?.quantity) && row.details.quantity > 0 ? row.details.quantity : 1);

// Shipments that carry a usage length, grouped by product key (oldest first inside a group).
export function groupShipments(rows) {
  const groups = new Map();
  for (const row of rows) {
    const usage = row.details?.usage;
    if (row.status === 'CANCELLED' || !usage || !row.details?.key) continue;
    if (!groups.has(row.details.key)) groups.set(row.details.key, []);
    groups.get(row.details.key).push(row);
  }
  return [...groups.entries()].map(([key, list]) => {
    const sorted = [...list].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
    const delivered = sorted.filter(row => row.status === 'COMPLETED').sort((a, b) => +deliveredAt(a) - +deliveredAt(b));
    // The newest shipment's settings win if the add-on was edited between purchases.
    const latest = delivered.at(-1) ?? sorted.at(-1);
    return {
      key, rows: sorted, delivered, latest,
      start: delivered.length ? deliveredAt(delivered[0]) : null,
      units: delivered.reduce((total, row) => total + quantityOf(row), 0),
    };
  });
}

// Turns one group and (for logs mode) the reading counts into the app-facing item.
// `counts` is `{ sinceCount, last14dCount }`, or null when it could not be read.
export function supplyItem(group, counts, now = new Date()) {
  const details = group.latest.details;
  const usage = details.usage;
  const lead = Number.isSafeInteger(details.reminderLeadDays) ? details.reminderLeadDays : DEFAULT_LEAD_DAYS;
  const item = {
    key: group.key, title: details.title ?? group.key, category: details.category ?? 'other',
    mode: usage.mode, state: 'awaiting_delivery', runsOutAt: null, reorderKey: group.key,
  };
  if (!group.start) return item;

  if (usage.mode === 'days') {
    const endsAt = new Date(+group.start + usage.days * group.units * DAY_MS);
    const remainingDays = Math.max(0, Math.ceil((+endsAt - +now) / DAY_MS));
    return {
      ...item, remainingDays, runsOutAt: endsAt.toISOString(),
      state: remainingDays <= 0 ? 'out' : remainingDays <= lead ? 'low' : 'ok',
    };
  }

  const totalUses = usage.uses * group.units;
  if (!counts || !Number.isFinite(counts.sinceCount) || !Number.isFinite(counts.last14dCount)) {
    // Usage cannot be read right now: show the pack, never a false alarm.
    return { ...item, state: 'ok', totalUses, remainingUses: null };
  }
  const remainingUses = Math.max(0, totalUses - counts.sinceCount);
  const perDay = counts.last14dCount / RECENT_DAYS;
  const daysLeft = perDay > 0 ? remainingUses / perDay : null;
  const runsOutAt = daysLeft === null ? null : new Date(+now + daysLeft * DAY_MS).toISOString();
  const low = remainingUses <= Math.max(1, Math.ceil(totalUses * 0.1)) || (daysLeft !== null && daysLeft <= lead);
  return { ...item, totalUses, remainingUses, runsOutAt, state: remainingUses === 0 ? 'out' : low ? 'low' : 'ok' };
}

// Counts of a user's typed glucose readings, from health-service. Null on any failure.
export async function fetchGlucoseUsage(userId, since) {
  const url = process.env.HEALTH_SERVICE_URL || 'http://health-service:5009';
  try {
    const res = await axios.get(`${url}/internal/glucose/usage/${userId}`, {
      params: { since: since.toISOString() }, timeout: 5000,
      headers: { 'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(), ...(await googleIdTokenHeader(url)) },
    });
    const data = res.data?.data;
    return Number.isFinite(data?.sinceCount) && Number.isFinite(data?.last14dCount) ? data : null;
  } catch (error) {
    warnFailure('coaching_supply_usage_unavailable', error);
    return null;
  }
}

async function userShipments(db, userId) {
  return db.coachingFulfillment.findMany({
    where: { userId, kind: { in: [...SHIPMENT_KINDS] }, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'asc' }, take: 200,
  });
}

async function supplyEntries(userId, now, fetchUsage) {
  const groups = groupShipments(await userShipments(prisma, userId));
  return Promise.all(groups.map(async group => {
    const needsCounts = group.start && group.latest.details.usage.mode === 'logs';
    return { group, item: supplyItem(group, needsCounts ? await fetchUsage(userId, group.start) : null, now) };
  }));
}

// What the app shows. Never throws: a supply problem must not break the membership view.
export async function loadSupplies(userId, { now = new Date(), fetchUsage = fetchGlucoseUsage } = {}) {
  try {
    return (await supplyEntries(userId, now, fetchUsage)).map(entry => entry.item);
  } catch (error) {
    warnFailure('coaching_supply_failed', error);
    return [];
  }
}

const STAGES = { low: { title: t => `Your ${t} is running low`, body: t => `Order more ${t} so you do not run out.` },
  out: { title: t => `Your ${t} has run out`, body: t => `Order more ${t} to keep going.` } };

// Marks a stage as sent on the newest delivered shipment. False if it was already sent.
async function claimReminder(userId, rowId, stage, now) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${userId}::bigint)`;
    const row = await tx.coachingFulfillment.findUnique({ where: { id: rowId } });
    if (!row || row.details?.reminders?.[stage]) return false;
    await tx.coachingFulfillment.update({ where: { id: rowId }, data: {
      details: { ...row.details, reminders: { ...(row.details?.reminders ?? {}), [stage]: now.toISOString() } },
    } });
    return true;
  });
}

// Scheduler entry point: one push per stage (low, out) per delivery. A newly delivered shipment re-arms
// because the stages are recorded on the newest delivered row.
export async function sendSupplyReminders({ now = new Date(), fetchUsage = fetchGlucoseUsage, notify = notifyCustomer, limit = 500 } = {}) {
  const delivered = await prisma.coachingFulfillment.findMany({
    where: { kind: { in: [...SHIPMENT_KINDS] }, status: 'COMPLETED' }, select: { userId: true },
    distinct: ['userId'], orderBy: { userId: 'asc' }, take: limit,
  });
  let scanned = 0, sent = 0;
  for (const { userId } of delivered) {
    scanned++;
    let entries;
    try { entries = await supplyEntries(userId, now, fetchUsage); } catch (error) { warnFailure('coaching_supply_failed', error); continue; }
    for (const { group, item } of entries) {
      if (item.state !== 'low' && item.state !== 'out') continue;
      const newest = group.delivered.at(-1);
      if (!newest || !(await claimReminder(userId, newest.id, item.state, now))) continue;
      const stage = STAGES[item.state];
      await notify(userId, { title: stage.title(item.title), body: stage.body(item.title), data: { type: 'coaching_supply', key: item.key } });
      sent++;
    }
  }
  return { scanned, sent };
}
