import { hasDiabetesFocus } from '../utils/diabetesFocus.js';
import prisma from '../db/prisma.js';
import { equipmentFit } from './homeSetup.js';
import { releaseExpiredRecoveryMode } from './cycleTrackingService.js';
import {
  startOfIsoWeek, dayString, dayToDate, COUNTED_WORKOUT_WHERE,
} from '../utils/sessionDay.js';

import { isoDayIST, shiftDay, hourIST, minuteIST } from '../utils/sessionDay.js';
import { dayStartHour } from '../utils/loggingDayContext.js';
import { morningPersona } from '../utils/persona.js';
import { fetchUserProfileInternal } from '../utils/fetchUserProfile.js';
import { getConsentStatusService } from './consentService.js';
import { emitJourneyInvalidate } from '../utils/journeyCacheBus.js';
import { getGoalStateService } from './goalService.js';

const RANGE_DAYS = { '4w': 28, '3m': 90, '1y': 365 };

function startOfRange(range) {
  const days = RANGE_DAYS[range] || RANGE_DAYS['4w'];
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

// Aggregate: total workouts/volume in range, volume trend by week,
// muscle-group split, current PRs — powers the Training Progress screen.
// Named "Training Progress" deliberately, not "Progress" — this app already
// has a ProgressHubScreen (badges/coins/challenges) and the two must never
// be confused, per the implementation plan's file-layout note.
export async function getProgressSummaryService(userId, range) {
  const since = startOfRange(range);
  // Only counted workouts count, so an empty quick-log or a rest day doesn't
  // inflate the "workouts" total on the Training Progress screen (matches the
  // home ring, the stats KPI and the streak).
  // The PR read does not depend on the sessions read: run them together. The
  // exercise include is narrowed to the one field the loop reads (muscleGroup).
  const [sessions, personalRecords] = await Promise.all([
    prisma.workoutSession.findMany({
      where: { userId, startedAt: { gte: since }, ...COUNTED_WORKOUT_WHERE },
      include: { exercises: { include: { exercise: { select: { muscleGroup: true } }, sets: { where: { completed: true } } } } },
    }),
    getPersonalRecordsService(userId),
  ]);

  let totalVolumeKg = 0;
  let totalDurationSeconds = 0;
  const volumeByWeek = {};
  const volumeByMuscleGroup = {};

  for (const session of sessions) {
    // Monday-start IST week, keyed on the day the user experienced — the same
    // boundary as the goal, the streak and the stats bars.
    const day = session.localDate ? dayToDate(session.localDate) : session.startedAt;
    const weekKey = dayString(startOfIsoWeek(day));
    volumeByWeek[weekKey] = volumeByWeek[weekKey] || 0;

    if (session.endedAt) {
      totalDurationSeconds += (session.endedAt - session.startedAt) / 1000;
    }
    for (const se of session.exercises) {
      const muscleGroup = se.exercise.muscleGroup;
      volumeByMuscleGroup[muscleGroup] = volumeByMuscleGroup[muscleGroup] || 0;
      for (const set of se.sets) {
        if (set.weightKg && set.reps) {
          const volume = Number(set.weightKg) * set.reps;
          totalVolumeKg += volume;
          volumeByWeek[weekKey] += volume;
          volumeByMuscleGroup[muscleGroup] += volume;
        }
      }
    }
  }

  const totalGroupVolume = Object.values(volumeByMuscleGroup).reduce((a, b) => a + b, 0) || 1;
  const muscleGroupSplit = Object.entries(volumeByMuscleGroup).map(([muscleGroup, volume]) => ({
    muscleGroup,
    percent: Math.round((volume / totalGroupVolume) * 100),
  }));

  return {
    range: range || '4w',
    totalWorkouts: sessions.length,
    totalVolumeKg: Math.round(totalVolumeKg),
    avgDurationSeconds: sessions.length ? Math.round(totalDurationSeconds / sessions.length) : 0,
    volumeTrend: Object.entries(volumeByWeek)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([weekStart, volumeKg]) => ({ weekStart, volumeKg: Math.round(volumeKg) })),
    muscleGroupSplit,
    personalRecords,
  };
}

// Top result per exercise, ranked by estimated volume (weight * reps) —
// same personal-records concept as exerciseLibraryService's per-exercise
// detail stats, just surfaced as a flat list across every exercise trained.
async function getPersonalRecordsService(userId, limit = 5) {
  // Done in SQL so only the top `limit` rows leave the database, not every set
  // the user ever logged. Reproduces the old JS exactly:
  //  - eligible sets: completed, weight and reps both non-null, user's own;
  //  - "best" per exercise NAME (not id: two exercises sharing a name merge) is
  //    the max weight*reps, computed in float8 like JS's Number*Number so ties
  //    and near-ties compare identically; the old loop only replaced on a strict
  //    >, so the first set seen wins a tie. findMany had no orderBy, so "first"
  //    is insertion (id) order -> ORDER BY id;
  //  - the final list was a stable sort by score desc over Map insertion order,
  //    i.e. the order each name was first seen -> tie-break on MIN(id) per name.
  const rows = await prisma.$queryRaw`
    WITH s AS (
      SELECT e."name" AS "name", ws."id" AS "id",
             ws."weightKg"::float8 AS "weightKg", ws."reps" AS "reps",
             ws."weightKg"::float8 * ws."reps"::float8 AS "score"
      FROM "health"."WorkoutSet" ws
      JOIN "health"."SessionExercise" se ON se."id" = ws."sessionExerciseId"
      JOIN "health"."WorkoutSession" sess ON sess."id" = se."sessionId"
      JOIN "health"."Exercise" e ON e."id" = se."exerciseId"
      WHERE ws."completed"
        AND ws."weightKg" IS NOT NULL
        AND ws."reps" IS NOT NULL
        AND sess."userId" = ${userId}
    ),
    best AS (
      SELECT DISTINCT ON ("name") "name", "weightKg", "reps", "score"
      FROM s
      ORDER BY "name", "score" DESC, "id" ASC
    ),
    firstSeen AS (
      SELECT "name", MIN("id") AS "firstId" FROM s GROUP BY "name"
    )
    SELECT b."name" AS "exerciseName", b."weightKg" AS "weightKg", b."reps" AS "reps"
    FROM best b
    JOIN firstSeen f ON f."name" = b."name"
    ORDER BY b."score" DESC, f."firstId" ASC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({ exerciseName: r.exerciseName, weightKg: Number(r.weightKg), reps: Number(r.reps) }));
}

// A simple, explicitly non-ML heuristic (see the implementation plan's Open
// Items) — days since a muscle group was last trained, against a fixed
// recovery window per group. "ready" if the window has elapsed or the
// group has never been trained; "recovering" otherwise. This intentionally
// does not personalize by intensity, sleep, or anything else Whoop-style —
// that's a real future upgrade, not a v1 promise.
const RECOVERY_WINDOW_DAYS = {
  chest: 2, back: 2, shoulders: 2, arms: 1, legs: 3, core: 1, cardio: 1, fullBody: 2,
};

// Injury-zone chips (FR-26) map to the muscle groups they should steer
// volume away from. Deliberately conservative and non-diagnostic: a knee
// chip suppresses leg emphasis, it does not diagnose anything or claim the
// alternative is "safe".
const INJURY_ZONE_GROUPS = {
  knee: ['legs'],
  shoulder: ['shoulders', 'chest'],
  lower_back: ['back', 'legs'],
  wrist: ['arms', 'chest'],
  // Elbows take the load in every press (chest/arms) and every pull (back).
  elbow: ['arms', 'chest', 'back'],
  neck: ['shoulders'],
  hip: ['legs'],
  ankle: ['legs', 'cardio'],
};

// FR-25's female_default: the doc's stated bias is lower-body/hip-mobility
// emphasis. Expressed as a scoring weight rather than a hard filter, so it
// nudges which saved routine surfaces first without ever hiding one.
const MODE_GROUP_WEIGHTS = {
  neutral: {},
  female_default: { legs: 1.35, core: 1.2 },
  // low_impact_recovery biases toward mobility/cardio/core and away from
  // heavy compound emphasis (FR-27) — paired with suppressPrPush below.
  low_impact_recovery: { cardio: 1.4, core: 1.3, legs: 0.7, chest: 0.8, back: 0.8 },
};

// Recovery mode stretches every window, so the engine stops declaring
// groups ready as eagerly. 1.5x is a judgement call, not a clinical figure.
const RECOVERY_MODE_WINDOW_MULTIPLIER = 1.5;

// Per muscle group, the most recent startedAt of a counted session that trained
// it. "Counted" mirrors COUNTED_WORKOUT_WHERE (finished, non-rest, >=1 completed
// set), so a rest day or an abandoned log doesn't mark a muscle as trained.
// Deliberately NOT time-bounded: daysSinceTrained is reported for any age.
// Prisma's NOT { type: 'rest' } compiles to a plain SQL <>, so a null type
// (never-confirmed draft) is excluded too - the same three-valued logic here.
// One row per group instead of the whole history.
function loadLastTrainedByGroup(userId) {
  return prisma.$queryRaw`
    SELECT e."muscleGroup"::text AS "muscleGroup", MAX(s."startedAt") AS "lastTrainedAt"
    FROM "health"."SessionExercise" se
    JOIN "health"."WorkoutSession" s ON s."id" = se."sessionId"
    JOIN "health"."Exercise" e ON e."id" = se."exerciseId"
    WHERE s."userId" = ${userId}
      AND s."endedAt" IS NOT NULL
      AND s."type" <> 'rest'::"health"."WorkoutType"
      AND EXISTS (
        SELECT 1 FROM "health"."SessionExercise" se2
        JOIN "health"."WorkoutSet" ws ON ws."sessionExerciseId" = se2."id"
        WHERE se2."sessionId" = s."id" AND ws."completed"
      )
    GROUP BY e."muscleGroup"
  `;
}

export async function getMuscleReadinessService(userId, { includeTargetMuscles = false } = {}) {
  const [lastTrainedRows, profile, templates] = await Promise.all([
    loadLastTrainedByGroup(userId),
    prisma.personalisationProfile.findUnique({ where: { userId } }),
    // Independent of readiness (only the scoring below needs it): start it now.
    loadSuggestionTemplates(userId),
  ]);

  // The mode is the stored value, lazily expired: a low_impact_recovery this
  // service's cycle sync set during the last period lapses back to neutral the
  // moment its window closes, so readiness never trusts a stale override.
  const mode = await releaseExpiredRecoveryMode(userId, profile?.programmingMode ?? 'neutral');
  const injuryZones = profile?.injuryZones ?? [];
  const windowMultiplier = mode === 'low_impact_recovery' ? RECOVERY_MODE_WINDOW_MULTIPLIER : 1;

  // Groups the user's injury chips say to steer away from — reported as
  // 'limited' rather than 'recovering', since nothing is healing here; the
  // user has simply asked us to route around it.
  const limitedGroups = new Set();
  for (const zone of injuryZones) {
    for (const group of INJURY_ZONE_GROUPS[zone] ?? []) limitedGroups.add(group);
  }

  const lastTrainedAt = {};
  for (const row of lastTrainedRows) lastTrainedAt[row.muscleGroup] = row.lastTrainedAt;

  const now = Date.now();
  const readiness = Object.keys(RECOVERY_WINDOW_DAYS).map((muscleGroup) => {
    const last = lastTrainedAt[muscleGroup];
    const daysSince = last ? (now - new Date(last).getTime()) / (24 * 60 * 60 * 1000) : Infinity;
    const windowDays = RECOVERY_WINDOW_DAYS[muscleGroup] * windowMultiplier;
    const status = limitedGroups.has(muscleGroup)
      ? 'limited'
      : daysSince >= windowDays ? 'ready' : 'recovering';
    return { muscleGroup, daysSinceTrained: last ? Math.round(daysSince) : null, status };
  });

  const suggestedTemplate = pickSuggestedTemplate(templates, readiness, mode, profile);
  if (includeTargetMuscles && suggestedTemplate) {
    const target = templates.find((template) => template.id === suggestedTemplate.id);
    suggestedTemplate.muscleGroups = [...new Set(target.exercises.map(({ exercise }) => exercise.muscleGroup))];
  }
  return {
    readiness,
    suggestedTemplate,
    // Echoed back so the client can render the "showing personalised
    // suggestions / show neutral instead" affordance (FR-25) without a
    // second round trip.
    programmingMode: mode,
    // FR-27: in recovery mode the client must not push PRs or progression
    // prompts. Sent as a plain instruction rather than making the client
    // infer it from the mode name.
    suppressPrPush: mode === 'low_impact_recovery',
  };
}

// Scores each saved routine by how many of its exercises' muscle groups are
// currently "ready," and returns the highest-scoring one — a deliberately
// simple recency heuristic (see the schema/service comment above), not a
// personalized recommendation model. The mode weights (FR-25/27) nudge the
// ranking; a 'limited' group (an injury chip the user set) scores zero for
// that exercise, so a routine built entirely around a limited group loses to
// one that isn't — but it's still returned rather than hidden if it's all
// the user has.
//
// Home setup (onboarding audit P2): a routine needing equipment the user said
// they don't have is only a candidate when NOTHING they own fits — the same
// "still returned rather than hidden if it's all the user has" rule as limited
// groups above. Unknown setup (never answered) changes nothing.
function loadSuggestionTemplates(userId) {
  return prisma.workoutTemplate.findMany({
    where: { userId },
    include: {
      exercises: { include: { exercise: { select: { muscleGroup: true, equipment: true } } } },
    },
  });
}

function pickSuggestedTemplate(all, readiness, mode = 'neutral', profile = null) {
  const statusByGroup = Object.fromEntries(readiness.map((r) => [r.muscleGroup, r.status]));
  const weights = MODE_GROUP_WEIGHTS[mode] ?? {};
  if (all.length === 0) return null;
  const fitting = all.filter((t) => equipmentFit(t, profile)?.fits !== false);
  const templates = fitting.length ? fitting : all;

  let best = null;
  let bestScore = -1;
  for (const template of templates) {
    const groups = template.exercises.map((te) => te.exercise.muscleGroup);
    const score = groups.reduce((sum, g) => {
      if (statusByGroup[g] === 'limited') return sum;
      if (statusByGroup[g] !== 'ready') return sum;
      return sum + (weights[g] ?? 1);
    }, 0) / (groups.length || 1);
    if (score > bestScore) {
      bestScore = score;
      best = template;
    }
  }
  return best ? { id: best.id, name: best.name, exerciseCount: best.exercises.length } : null;
}

const ENERGY_MOODS = { fresh: 'Good', normal: 'Okay', tired: 'Tired', sore: 'Tired' };
const ENERGY_POINTS = { fresh: 85, normal: 65, tired: 35, sore: 20 };
const MOOD_ENERGY = { Good: 'fresh', Calm: 'normal', Okay: 'normal', Tired: 'tired' };
const RECOVERY_POINTS = { ready: 85, recovering: 45, limited: 15 };
const DAY_MS = 86400000;

export function morningWindowOpen(now) {
  const minutes = hourIST(now) * 60 + minuteIST(now);
  return minutes >= dayStartHour() * 60 && minutes < 930;
}

export async function saveMorningEnergy(userId, energy, now = new Date()) {
  if (typeof energy !== 'string' || !Object.hasOwn(ENERGY_MOODS, energy)) {
    throw Object.assign(new Error('Choose Fresh, Normal, Tired or Sore.'), { status: 400 });
  }
  if (!morningWindowOpen(now)) {
    throw Object.assign(new Error('The morning check-in is closed for today.'), { status: 409 });
  }
  const localDate = isoDayIST(now);
  const slot = 'morning';
  const where = { userId_localDate_slot: { userId, localDate, slot } };
  try {
    await prisma.wellnessMoodCheckIn.upsert({
      where,
      create: { userId, localDate, slot, energy, mood: ENERGY_MOODS[energy], energyOnly: true },
      update: { energy },
    });
  } catch (err) {
    // If a detailed submission created the row at the same time, keep its mood and note.
    if (err.code !== 'P2002') throw err;
    await prisma.wellnessMoodCheckIn.update({ where, data: { energy } });
  }
  await prisma.wellnessMoodCheckIn.updateMany({
    where: { userId, localDate, slot, energy, energyOnly: true },
    data: { mood: ENERGY_MOODS[energy] },
  });
  emitJourneyInvalidate(userId);
}

function zScore(value, history) {
  if (value == null || history.length < 7) return null;
  const mean = history.reduce((sum, entry) => sum + entry, 0) / history.length;
  const spread = Math.sqrt(history.reduce((sum, entry) => sum + (entry - mean) ** 2, 0) / history.length);
  return spread > 0 ? (value - mean) / spread : null;
}

function metricZScore(rows, date) {
  const current = rows.find((row) => row.date === date);
  if (!current) return null;
  const first = shiftDay(date, -30);
  return zScore(current.value, rows
    .filter((row) => row.date >= first && row.date < date && row.source === current.source)
    .map((row) => row.value));
}

function bounded(value) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function weightedScore(signals) {
  const available = signals.filter(([value]) => value != null);
  if (!available.length) return null;
  return bounded(available.reduce((total, [value, weight]) => total + value * weight, 0) /
    available.reduce((total, [, weight]) => total + weight, 0));
}

function labTrend(labs) {
  const [latest] = labs;
  if (!latest) return null;
  const previous = labs.find(row => Date.parse(latest.localDate) - Date.parse(row.localDate) >= 30 * DAY_MS);
  if (!previous) return null;
  const days = (Date.parse(latest.localDate) - Date.parse(previous.localDate)) / DAY_MS;
  const baselineValue = Number(previous.value);
  const latestValue = Number(latest.value);
  const delta = latestValue - baselineValue;
  if (!Number.isFinite(delta)) return null;
  return {
    marker: 'hba1c',
    changePer90Days: Math.round(delta * 9000 / days) / 100,
    baselineValue,
    baselineDate: previous.localDate,
    latestValue,
    latestDate: latest.localDate,
  };
}

export function buildMorningSummary({
  persona, date, canCheckIn, moodRows, activity, sleep, hrv, habitDays, readiness, labs, weekly,
}) {
  const latest = moodRows[0];
  const energy = latest?.localDate === date ? (latest.energy ?? MOOD_ENERGY[latest.mood] ?? null) : null;
  const latestEnergy = latest?.energy ?? MOOD_ENERGY[latest?.mood] ?? null;
  const activeDays = new Set([
    ...habitDays,
    ...moodRows.filter((row) => row.localDate >= shiftDay(date, -6)).map((row) => row.localDate),
    ...activity.filter((row) => row.date >= shiftDay(date, -6) && row.value > 0).map((row) => row.date),
  ]).size;
  const trend = labTrend(labs);
  const oldest = labs.at(-1);
  const hba1cBaseline = !trend && oldest ? {
    value: Number(oldest.value),
    date: oldest.localDate,
    nextDueDate: shiftDay(oldest.localDate, 90),
  } : null;
  const base = { persona, canCheckIn, energy, latestEnergy, activeDays, weekly, labTrend: trend, hba1cBaseline };
  if (persona === 'explorer') {
    const readings = moodRows.map((row) => ENERGY_POINTS[row.energy ?? MOOD_ENERGY[row.mood]])
      .filter((value) => value != null).slice(0, 7);
    const days = readings.length;
    return {
      ...base, baselineDays: days,
      baselineScore: days === 7
        ? weightedScore(readings.map((value) => [value, 1]))
        : null,
    };
  }

  const forRecentNight = (rows) => rows.some((row) => row.date === date) ? date : shiftDay(date, -1);
  const sleepZ = metricZScore(sleep, forRecentNight(sleep));
  const hrvZ = metricZScore(hrv, forRecentNight(hrv));
  const sleepSignal = sleepZ == null ? null : bounded(70 + Math.min(0, sleepZ) * 15);
  const hrvSignal = hrvZ == null ? null : bounded(70 + hrvZ * 15);

  if (persona === 'training') {
    const groups = readiness?.readiness ?? [];
    const target = readiness?.suggestedTemplate?.muscleGroups ?? [];
    const targetMuscles = groups.filter((group) => target.includes(group.muscleGroup));
    const relevant = targetMuscles.length ? targetMuscles : groups.filter((group) => group.daysSinceTrained != null);
    const muscle = weightedScore(relevant.map((group) => [RECOVERY_POINTS[group.status], 1]));
    const recovery = weightedScore([[sleepSignal, 1], [hrvSignal, 1]]) ?? ENERGY_POINTS[energy];
    const score = recovery == null ? null : weightedScore([[muscle, 1], [recovery, 2]]);
    return {
      ...base, score, targetMuscles: targetMuscles.length ? targetMuscles : relevant.slice(0, 3),
      verdict: score == null ? null : score >= 70 ? 'ready' : score >= 45 ? 'steady' : 'recovery',
      source: sleepSignal != null || hrvSignal != null ? 'personal_baseline' : energy ? 'check_in' : null,
    };
  }

  // Use the previous full day's steps so a morning reading does not treat a
  // partially elapsed day as a drop in activity.
  const stepsZ = metricZScore(activity, shiftDay(date, -1));
  const stepsSignal = stepsZ == null ? null : bounded(65 + stepsZ * 15);
  const deviceScore = weightedScore([[sleepSignal, 2], [stepsSignal, 1]]);
  const habitSignal = activeDays ? 45 + activeDays * 7 : null;
  const selfReported = energy ? weightedScore([[ENERGY_POINTS[energy], 3], [habitSignal, 1]]) : null;
  // A lab trend is shown as separate context. Daily energy is not a lab
  // assessment and does not change when a user uploads a historical result.
  const score = deviceScore ?? selfReported;
  return {
    ...base, score,
    source: deviceScore != null ? 'personal_baseline' : energy ? 'check_in' : null,
    tip: energy === 'tired' || energy === 'sore' ? 'recovery' : 'post_meal_walk',
  };
}

export async function getMorningSummary(userId, { now = new Date(), trainingOnly = false } = {}) {
  const date = isoDayIST(now);
  const from = shiftDay(date, -31);
  const [profile, guidance, consent, goalPlan] = await Promise.all([
    fetchUserProfileInternal(userId),
    prisma.guidanceProfile.findUnique({ where: { userId }, select: { riskBucket: true, confirmedAt: true } }),
    getConsentStatusService(userId),
    trainingOnly ? null : prisma.goalPlan.findUnique({ where: { userId }, select: { draft: true } }),
  ]);
  const persona = morningPersona(profile, guidance);
  if (trainingOnly && persona !== 'training') return null;
  const weekAgo = shiftDay(date, -6);
  const [moodRows, daily, biometrics, water, food, workouts, readiness, labs, weekly] = await Promise.all([
    prisma.wellnessMoodCheckIn.findMany({
      where: { userId, slot: 'morning', localDate: { lte: date },
        ...(persona === 'explorer' ? { OR: [{ energy: { not: null } }, { mood: { in: Object.keys(MOOD_ENERGY) } }] } : {}) },
      orderBy: { localDate: 'desc' }, take: 7,
      select: { localDate: true, energy: true, mood: true },
    }),
    consent.granted && !trainingOnly ? prisma.dailyActivityMetric.findMany({
      where: { userId, date: { gte: from, lte: date }, steps: { not: null } },
      select: { date: true, steps: true, source: true },
    }) : [],
    consent.granted && persona !== 'explorer' ? prisma.biometricEntry.findMany({
      where: { userId, localDate: { gte: from, lte: date }, metric: { in: ['sleep_minutes', 'hrv'] },
        source: { in: ['healthkit', 'health_connect'] } },
      select: { metric: true, localDate: true, value: true, source: true },
    }) : [],
    trainingOnly ? [] : prisma.waterLog.findMany({
      where: { userId, localDate: { gte: weekAgo, lte: date } }, distinct: ['localDate'], select: { localDate: true },
    }),
    trainingOnly ? [] : prisma.foodLog.findMany({
      where: { userId, localDate: { gte: weekAgo, lte: date } }, distinct: ['localDate'], select: { localDate: true },
    }),
    trainingOnly ? [] : prisma.workoutSession.findMany({
      where: { userId, localDate: { gte: weekAgo, lte: date }, OR: [COUNTED_WORKOUT_WHERE, { attendedAt: { not: null } }] },
      distinct: ['localDate'], select: { localDate: true },
    }),
    persona === 'training' ? getMuscleReadinessService(userId, { includeTargetMuscles: true }) : null,
    !trainingOnly && guidance?.confirmedAt ? prisma.biometricEntry.findMany({
      where: { userId, metric: 'hba1c', localDate: { lte: date } },
      orderBy: { localDate: 'desc' }, select: { localDate: true, value: true },
    }) : [],
    persona === 'training' && !trainingOnly ? getGoalStateService(userId, { persist: false }) : null,
  ]);
  const series = (metric) => biometrics.filter((row) => row.metric === metric)
    .map((row) => ({ date: row.localDate, value: Number(row.value), source: row.source }));
  const summary = buildMorningSummary({
    persona, date, canCheckIn: morningWindowOpen(now), moodRows,
    activity: daily.map((row) => ({ date: row.date, value: row.steps, source: row.source })),
    sleep: series('sleep_minutes'), hrv: series('hrv'),
    habitDays: [...water, ...food, ...workouts].map((row) => row.localDate),
    readiness, labs, weekly: weekly && {
      completed: weekly.completedThisWeek, target: weekly.sessionsPerWeek, weekStart: weekly.weekStart,
    },
  });
  return trainingOnly ? summary : { ...summary, hasPrediabetesGoal: hasDiabetesFocus({ goalPlan, guidance }) };
}
