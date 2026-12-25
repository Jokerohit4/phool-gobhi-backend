import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCoachNote } from '../utils/coachNote.js';

const today = new Date('2026-12-26T10:00:00Z');
const checkin = { kind: 'checkin', channel: 'offline', eventDate: '2026-12-26', note: ' met at the gym ' };

test('keeps an offline check-in and drops a stray reason', () => {
  assert.deepEqual(parseCoachNote({ ...checkin, reason: 'cost' }, today), {
    kind: 'checkin', channel: 'offline', eventDate: '2026-12-26', reason: null, note: 'met at the gym',
  });
});

test('a diagnosis or a stop needs a known reason', () => {
  assert.throws(() => parseCoachNote({ ...checkin, kind: 'stopped' }, today), /reason/);
  assert.equal(parseCoachNote({ ...checkin, kind: 'diagnosis', reason: 'diabetes' }, today).reason, 'diabetes');
});

test('rejects impossible and future dates', () => {
  assert.throws(() => parseCoachNote({ ...checkin, eventDate: '2026-02-30' }, today), /eventDate/);
  assert.throws(() => parseCoachNote({ ...checkin, eventDate: '2027-01-05' }, today), /future/);
});
