import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMorningSummary, morningWindowOpen } from '../services/progressService.js';
import { morningPersona } from '../utils/persona.js';

const date = '2026-11-25';
const morning = {
  date, canCheckIn: true, moodRows: [], activity: [], sleep: [], hrv: [],
  habitDays: [], readiness: null, labs: [], weekly: null,
};
const training = {
  readiness: [{ muscleGroup: 'quads', daysSinceTrained: 2, status: 'ready' }],
  suggestedTemplate: { muscleGroups: ['quads'] },
};
const history = Array.from({ length: 7 }, (_, i) => ({
  date: '2026-11-' + String(11 + i).padStart(2, '0'), value: 400 + i * 5,
}));

test('training combines same-source personal baseline and target muscle readiness', () => {
  const summary = buildMorningSummary({
    ...morning, persona: morningPersona({ persona: 'linked_gym' }), readiness: training,
    sleep: [...history, { date, value: 419 }],
    hrv: [...history, { date, value: 425 }],
  });
  assert.equal(summary.persona, 'training');
  assert.equal(summary.source, 'personal_baseline');
  assert.equal(summary.verdict, 'ready');
  assert.ok(summary.score <= 100 && summary.score >= 70);
  assert.deepEqual(summary.targetMuscles, training.readiness);
});

test('wellness lab triage takes precedence over training and excludes muscle data', () => {
  const persona = morningPersona({ persona: 'linked_gym' }, { riskBucket: 'AMBER' });
  const summary = buildMorningSummary({
    ...morning, persona, readiness: training,
    moodRows: [{ localDate: date, energy: 'tired' }],
    habitDays: [date, '2026-11-24', '2026-11-24'],
    labs: [{ localDate: date, value: 5.5 }, { localDate: '2026-08-27', value: 5.8 }],
  });
  assert.equal(summary.source, 'check_in');
  assert.equal(summary.tip, 'recovery');
  assert.equal(summary.activeDays, 2);
  assert.equal(summary.labTrend.changePer90Days, -0.3);
  assert.equal(Object.hasOwn(summary, 'targetMuscles'), false);
});

test('no-watch training starts without a verdict, then uses fresh or sore energy', () => {
  const input = { ...morning, persona: 'training', readiness: training };
  assert.equal(buildMorningSummary(input).score, null);
  const checked = (energy) => buildMorningSummary({
    ...input, moodRows: [{ localDate: date, energy }],
  });
  assert.equal(checked('fresh').source, 'check_in');
  assert.equal(checked('fresh').verdict, 'ready');
  assert.equal(checked('sore').verdict, 'recovery');
});

test('does not compare iOS SDNN with Android RMSSD or an incomplete baseline', () => {
  const summary = buildMorningSummary({
    ...morning, persona: 'training', readiness: training,
    hrv: [...history.map((entry) => ({ ...entry, source: 'healthkit' })),
      { date, value: 60, source: 'health_connect' }],
  });
  assert.equal(summary.score, null);
});

test('marketplace unlocks a seven-day energy baseline with measured check-ins', () => {
  const persona = morningPersona({ persona: 'explorer' });
  const moodRows = Array.from({ length: 7 }, (_, i) => ({
    localDate: '2026-11-' + (25 - i), energy: 'normal',
  }));
  assert.equal(buildMorningSummary({ ...morning, persona, moodRows: moodRows.slice(0, 6) }).baselineScore, null);
  const summary = buildMorningSummary({ ...morning, persona, moodRows });
  assert.equal(summary.baselineDays, 7);
  assert.equal(summary.baselineScore, 65);
  assert.equal(Object.hasOwn(summary, 'targetMuscles'), false);
});

test('the energy window closes at 15:30 IST', () => {
  assert.equal(morningWindowOpen(new Date('2026-11-25T09:59:00Z')), true);
  assert.equal(morningWindowOpen(new Date('2026-11-25T10:00:00Z')), false);
});
