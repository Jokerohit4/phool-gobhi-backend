import { shiftDay } from './sessionDay.js';

// Day 0 to Day 90: the website promises that a follow-up HbA1c is compared
// with the person's FIRST saved result (their Day 0), next to what they
// logged in between. The morning card keeps its own "most recent eligible
// pair" rule; this comparison always anchors on the first reading.

export const FOLLOW_UP_DAYS = 90;
// A second reading this soon after Day 0 is shown, but not called a follow-up:
// HbA1c reflects roughly three months, so a few weeks apart says little.
export const MIN_COMPARISON_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const round1 = (value) => Math.round(value * 10) / 10;

function countInRange(days, from, to) {
  return new Set(days.filter((day) => day >= from && day <= to)).size;
}

/**
 * Pure: builds the Day 0 vs follow-up view from already-fetched rows.
 * readings: [{ localDate: 'YYYY-MM-DD', value }] in any order.
 * mealDays / workoutDays: 'YYYY-MM-DD' strings (duplicates allowed).
 * today: 'YYYY-MM-DD' in the user's day (IST).
 */
export function buildHba1cComparison({ readings, mealDays = [], workoutDays = [], today }) {
  const points = readings
    .map((row) => ({ date: row.localDate, value: Number(row.value) }))
    .filter((row) => typeof row.date === 'string' && Number.isFinite(row.value) && row.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) return null;

  const baseline = points[0];
  const last = points.at(-1);
  const followUp = last.date !== baseline.date && daysBetween(baseline.date, last.date) >= MIN_COMPARISON_DAYS
    ? last
    : null;
  const periodEnd = followUp ? followUp.date : today;
  const periodDays = Math.max(1, daysBetween(baseline.date, periodEnd) + 1);
  const weeks = periodDays / 7;
  const workouts = countInRange(workoutDays, baseline.date, periodEnd);

  return {
    marker: 'hba1c',
    unit: '%',
    baseline,
    followUp,
    change: followUp ? round1(followUp.value - baseline.value) : null,
    daysBetween: followUp ? daysBetween(baseline.date, followUp.date) : null,
    // Day 0 is the baseline date itself, so the day it is saved reads "Day 0".
    dayNumber: Math.max(0, daysBetween(baseline.date, today)),
    followUpDueDate: shiftDay(baseline.date, FOLLOW_UP_DAYS),
    followUpDue: !followUp && daysBetween(baseline.date, today) >= FOLLOW_UP_DAYS - 7,
    readings: points,
    logs: {
      from: baseline.date,
      to: periodEnd,
      days: periodDays,
      mealDays: countInRange(mealDays, baseline.date, periodEnd),
      workoutDays: workouts,
      workoutsPerWeek: round1(workouts / Math.max(1, weeks)),
    },
  };
}
