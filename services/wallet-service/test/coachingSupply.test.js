// Supply maths for shipped products and the reminder tick.
// Run with: node --experimental-test-module-mocks --test
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const day = 86400000;
const NOW = new Date('2026-12-20T06:00:00.000Z');
const ago = days => new Date(+NOW - days * day).toISOString();
let supply, rows, sent, failures;

const copy = value => structuredClone(value);
const matches = (row, where) => Object.entries(where).every(([key, value]) => {
  if (value?.in) return value.in.includes(row[key]);
  if (value && typeof value === 'object' && 'not' in value) return row[key] !== value.not;
  return row[key] === value;
});

before(async t => {
  const db = {
    $transaction: async fn => fn(db),
    $executeRaw: async () => 0,
    coachingFulfillment: {
      findMany: async ({ where, distinct }) => {
        const found = rows.filter(row => matches(row, where)).map(copy);
        if (!distinct) return found;
        return [...new Map(found.map(row => [row.userId, { userId: row.userId }])).values()];
      },
      findUnique: async ({ where }) => copy(rows.find(row => row.id === where.id) ?? null),
      update: async ({ where, data }) => Object.assign(rows.find(row => row.id === where.id), copy(data)),
    },
  };
  t.mock.module('../db/prisma.js', { exports: { default: db } });
  t.mock.module('../utils/googleIdToken.js', { exports: { googleIdTokenHeader: async () => ({}) } });
  t.mock.module('../utils/notifyCustomer.js', { exports: { notifyCustomer: async () => {} } });
  t.mock.module('axios', { exports: { default: { get: async () => { throw new Error('unused'); } } } });
  supply = await import('../services/coachingSupply.js');
});

let nextId;
function shipment(overrides = {}, details = {}) {
  const row = {
    id: nextId++, userId: 7, kind: 'PRODUCT_ADDON', status: 'COMPLETED', createdAt: ago(30), updatedAt: ago(10),
    details: { key: 'ADDON_CGM_SENSOR', title: 'CGM sensor', category: 'consumable', quantity: 1, usage: { mode: 'days', days: 14 }, reminderLeadDays: 3, deliveredAt: ago(10), ...details },
    ...overrides,
  };
  rows.push(row);
  return row;
}
beforeEach(() => { rows = []; sent = []; failures = 0; nextId = 1; });

const item = (list, counts) => supply.supplyItem(supply.groupShipments(list)[0], counts, NOW);

test('days mode: remaining time, low inside the lead window, out at the end', () => {
  shipment({}, { deliveredAt: ago(2) });
  const ok = item(rows);
  assert.deepEqual([ok.mode, ok.state, ok.remainingDays, ok.reorderKey, ok.title, ok.category], ['days', 'ok', 12, 'ADDON_CGM_SENSOR', 'CGM sensor', 'consumable']);
  assert.equal(ok.runsOutAt, new Date(+new Date(ago(2)) + 14 * day).toISOString());
  rows[0].details.deliveredAt = ago(11);
  assert.deepEqual([item(rows).state, item(rows).remainingDays], ['low', 3]);
  rows[0].details.deliveredAt = ago(10);
  assert.deepEqual([item(rows).state, item(rows).remainingDays], ['ok', 4]);
  rows[0].details.deliveredAt = ago(14);
  assert.deepEqual([item(rows).state, item(rows).remainingDays], ['out', 0]);
  rows[0].details.deliveredAt = ago(40);
  assert.deepEqual([item(rows).state, item(rows).remainingDays], ['out', 0]);
});

test('days mode stacks units from the first delivery and ignores cancelled shipments', () => {
  shipment({}, { quantity: 2, deliveredAt: ago(20) });
  shipment({}, { quantity: 1, deliveredAt: ago(5) });
  shipment({ status: 'CANCELLED' }, { quantity: 9, deliveredAt: ago(1) });
  const stacked = item(rows);
  // 3 units x 14 days from day -20 ends in 22 days.
  assert.deepEqual([stacked.state, stacked.remainingDays], ['ok', 22]);
});

test('a product with no delivered shipment is awaiting delivery and shows no numbers', () => {
  shipment({ status: 'REQUESTED' }, { deliveredAt: undefined });
  shipment({ status: 'CONFIRMED' }, { deliveredAt: undefined });
  const waiting = item(rows);
  assert.deepEqual([waiting.state, waiting.remainingDays, waiting.runsOutAt], ['awaiting_delivery', undefined, null]);
  assert.equal(supply.groupShipments(rows)[0].start, null);
});

test('shipments without a usage length, key, or with another product key are not supplies', () => {
  shipment({}, { usage: null });
  shipment({}, { key: undefined });
  assert.deepEqual(supply.groupShipments(rows), []);
  shipment({}, { key: 'ADDON_OTHER', title: 'Other' });
  shipment({}, { key: 'ADDON_CGM_SENSOR' });
  assert.deepEqual(supply.groupShipments(rows).map(group => [group.key, group.rows.length]), [['ADDON_OTHER', 1], ['ADDON_CGM_SENSOR', 1]]);
});

test('the delivery date falls back to the last update when none was recorded', () => {
  shipment({ updatedAt: ago(13) }, { deliveredAt: undefined });
  assert.deepEqual([item(rows).state, item(rows).remainingDays], ['low', 1]);
});

test('logs mode: uses left, pace-based runout, low by count or by pace, out at zero', () => {
  shipment({ kind: 'GLUCOMETER_STRIPS_ADDON' }, { key: 'ADDON_GLUCOMETER_STRIPS', title: 'Strips', quantity: 2, usage: { mode: 'logs', logType: 'glucose_reading', uses: 25 }, reminderLeadDays: 5 });
  const roomy = item(rows, { sinceCount: 10, last14dCount: 14 });
  assert.deepEqual([roomy.state, roomy.remainingUses, roomy.totalUses], ['ok', 40, 50]);
  assert.equal(roomy.runsOutAt, new Date(+NOW + 40 * day).toISOString());
  // 4 readings a day, 20 left: 5 days to go, inside the 5 day lead.
  assert.equal(item(rows, { sinceCount: 30, last14dCount: 56 }).state, 'low');
  // Barely any recent pace but only 5 strips left (10% of 50).
  assert.equal(item(rows, { sinceCount: 45, last14dCount: 0 }).state, 'low');
  assert.equal(item(rows, { sinceCount: 45, last14dCount: 0 }).runsOutAt, null);
  assert.equal(item(rows, { sinceCount: 44, last14dCount: 0 }).state, 'ok');
  const out = item(rows, { sinceCount: 80, last14dCount: 3 });
  assert.deepEqual([out.state, out.remainingUses], ['out', 0]);
});

test('logs mode without readable counts is never a false alarm', () => {
  shipment({}, { usage: { mode: 'logs', logType: 'glucose_reading', uses: 25 } });
  for (const counts of [null, {}, { sinceCount: 'x', last14dCount: 2 }]) {
    const unknown = item(rows, counts);
    assert.deepEqual([unknown.state, unknown.remainingUses, unknown.totalUses, unknown.runsOutAt], ['ok', null, 25, null]);
  }
});

test('loadSupplies reads counts since the first delivery and never throws', async () => {
  shipment({}, { usage: { mode: 'logs', logType: 'glucose_reading', uses: 25 }, deliveredAt: ago(6) });
  shipment({}, { key: 'ADDON_BOTTLE', title: 'Bottle', usage: { mode: 'days', days: 30 }, deliveredAt: ago(1) });
  const calls = [];
  const supplies = await supply.loadSupplies(7, { now: NOW, fetchUsage: async (userId, since) => { calls.push([userId, since.toISOString()]); return { sinceCount: 3, last14dCount: 7 }; } });
  assert.deepEqual(calls, [[7, ago(6)]]);
  assert.deepEqual(supplies.map(row => [row.key, row.state]), [['ADDON_CGM_SENSOR', 'ok'], ['ADDON_BOTTLE', 'ok']]);
  assert.deepEqual(await supply.loadSupplies(7, { now: NOW, fetchUsage: async () => { throw new Error('boom'); } }), []);
});

const tick = () => supply.sendSupplyReminders({
  now: NOW, fetchUsage: async () => null,
  notify: async (userId, message) => { sent.push([userId, message]); },
});

test('the tick sends one push per stage and records it on the newest delivery', async () => {
  const sensor = shipment({}, { deliveredAt: ago(12) });
  assert.deepEqual(await tick(), { scanned: 1, sent: 1 });
  assert.equal(sent[0][0], 7);
  assert.deepEqual(sent[0][1], { title: 'Your CGM sensor is running low', body: 'Order more CGM sensor so you do not run out.', data: { type: 'coaching_supply', key: 'ADDON_CGM_SENSOR' } });
  assert.equal(sensor.details.reminders.low, NOW.toISOString());
  assert.equal(sensor.details.reminders.out, undefined);
  assert.deepEqual(await tick(), { scanned: 1, sent: 0 });
  sensor.details.deliveredAt = ago(15);
  assert.deepEqual(await tick(), { scanned: 1, sent: 1 });
  assert.equal(sent[1][1].title, 'Your CGM sensor has run out');
  assert.deepEqual(sensor.details.reminders, { low: NOW.toISOString(), out: NOW.toISOString() });
  assert.deepEqual(await tick(), { scanned: 1, sent: 0 });
  assert.equal(sent.length, 2);
});

test('a newly delivered shipment re-arms the reminders', async () => {
  const first = shipment({}, { deliveredAt: ago(20) });
  assert.equal((await tick()).sent, 1);
  assert.ok(first.details.reminders.out);
  // A second unit arrives: 2 units from day -20 last until day +8, so nothing is due.
  const second = shipment({ createdAt: ago(1) }, { deliveredAt: ago(1) });
  assert.deepEqual(await tick(), { scanned: 1, sent: 0 });
  assert.equal(second.details.reminders, undefined);
  // Later it runs low again: the stage is recorded on the newest delivery, so it fires once more.
  first.details.deliveredAt = ago(26);
  assert.deepEqual(await tick(), { scanned: 1, sent: 1 });
  assert.equal(sent.at(-1)[1].title, 'Your CGM sensor is running low');
  assert.ok(second.details.reminders.low);
  assert.deepEqual(await tick(), { scanned: 1, sent: 0 });
});

test('healthy supplies, undelivered shipments and unreadable counts send nothing', async () => {
  shipment({}, { deliveredAt: ago(1) });
  shipment({ userId: 8, status: 'REQUESTED' }, { deliveredAt: undefined });
  shipment({ userId: 9 }, { key: 'ADDON_STRIPS', usage: { mode: 'logs', logType: 'glucose_reading', uses: 25 } });
  assert.deepEqual(await tick(), { scanned: 2, sent: 0 });
  assert.deepEqual(sent, []);
});

test('the tick scans every delivered user and notifies each once', async () => {
  shipment({}, { deliveredAt: ago(12) });
  shipment({ userId: 8 }, { deliveredAt: ago(13) });
  const result = await supply.sendSupplyReminders({
    now: NOW, fetchUsage: async () => null,
    notify: async userId => { sent.push(userId); },
  });
  assert.deepEqual(result, { scanned: 2, sent: 2 });
  assert.deepEqual(sent.sort(), [7, 8]);
});
