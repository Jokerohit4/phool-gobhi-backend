import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHba1cComparison } from '../utils/hba1cComparison.js';

const today = '2026-12-08';

test('no saved HbA1c means no comparison', () => {
  assert.equal(buildHba1cComparison({ readings: [], today }), null);
});

test('a single reading is Day 0 with a follow-up due 90 days later', () => {
  const view = buildHba1cComparison({ readings: [{ localDate: '2026-12-01', value: '6.4' }], today });
  assert.deepEqual(view.baseline, { date: '2026-12-01', value: 6.4 });
  assert.equal(view.followUp, null);
  assert.equal(view.change, null);
  assert.equal(view.dayNumber, 7);
  assert.equal(view.followUpDueDate, '2027-03-01');
  assert.equal(view.followUpDue, false);
});

test('the follow-up is compared with the FIRST reading, not the one before it', () => {
  const view = buildHba1cComparison({
    readings: [
      { localDate: '2026-12-01', value: '6.1' },
      { localDate: '2026-06-01', value: '6.9' },
      { localDate: '2026-09-01', value: '6.5' },
    ],
    today,
  });
  assert.deepEqual(view.baseline, { date: '2026-06-01', value: 6.9 });
  assert.deepEqual(view.followUp, { date: '2026-12-01', value: 6.1 });
  assert.equal(view.change, -0.8);
  assert.equal(view.daysBetween, 183);
  assert.equal(view.readings.length, 3);
});

test('a second reading under 30 days after Day 0 is listed but not called a follow-up', () => {
  const view = buildHba1cComparison({
    readings: [{ localDate: '2026-11-20', value: 6.4 }, { localDate: '2026-12-05', value: 6.3 }],
    today,
  });
  assert.equal(view.followUp, null);
  assert.equal(view.readings.length, 2);
  assert.equal(view.logs.to, today);
});

test('logs count distinct days between Day 0 and the follow-up only', () => {
  const view = buildHba1cComparison({
    readings: [{ localDate: '2026-09-01', value: 7.0 }, { localDate: '2026-11-30', value: 6.6 }],
    mealDays: ['2026-08-31', '2026-09-01', '2026-09-01', '2026-10-10', '2026-11-30', '2026-12-01'],
    workoutDays: ['2026-09-02', '2026-09-09', '2026-09-16', '2026-12-02'],
    today,
  });
  assert.equal(view.logs.days, 91);
  assert.equal(view.logs.mealDays, 3);
  assert.equal(view.logs.workoutDays, 3);
  assert.equal(view.logs.workoutsPerWeek, 0.2);
});

test('the follow-up reminder opens a week before Day 90', () => {
  const due = buildHba1cComparison({ readings: [{ localDate: '2026-09-15', value: 6.2 }], today });
  assert.equal(due.dayNumber, 84);
  assert.equal(due.followUpDue, true);
});

test('future-dated and unreadable values are ignored', () => {
  const view = buildHba1cComparison({
    readings: [{ localDate: '2026-12-01', value: 'n/a' }, { localDate: '2027-01-01', value: 6 }, { localDate: '2026-11-01', value: 6.5 }],
    today,
  });
  assert.equal(view.readings.length, 1);
  assert.equal(view.baseline.date, '2026-11-01');
});
