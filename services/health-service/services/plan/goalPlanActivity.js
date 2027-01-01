import { COUNTED_WORKOUT_WHERE, isoDayIST, loggingDayStart, shiftDay } from '../../utils/sessionDay.js';
import { sumFoodLogs } from '../ledger/nutritionService.js';
import { foodTargetProgress } from '../ledger/foodTargetProgress.js';
import { getConsentStatusService } from '../consentService.js';
import { hasBiometricConsentService } from '../biometricConsentService.js';
import { hasCoachScopeService } from '../coachConsentService.js';
import { getNutritionConsentService } from '../ledger/ledgerConsentService.js';
import { partialPoints } from './dayEffort.js';
import { activeDoctorPlans, applyDoctorTargets } from '../ledger/doctorPlan.js';

const FOOD_KEYS = ['calories', 'protein', 'meals'];
const MAIN_MEALS = ['breakfast', 'lunch', 'dinner'];

export async function goalActivitySources(userId, days) {
  const keys = new Set(days.flatMap(day => day.tasks.map(task => task.key)));
  const [food, body, device, water] = await Promise.all([
    FOOD_KEYS.some(key => keys.has(key)) && getNutritionConsentService(userId),
    (keys.has('steps') || keys.has('sleep')) && hasBiometricConsentService(userId),
    (keys.has('steps') || keys.has('sleep') || keys.has('walk')) && getConsentStatusService(userId),
    keys.has('water') && hasCoachScopeService(userId, 'basic'),
  ]);
  return { food: food?.granted === true, body: Boolean(body), device: device?.granted === true, water: Boolean(water) };
}

/**
 * What the person's own logs say about each day of a goal plan.
 *
 * `completed` holds the tasks the logs finish, and is what completions and the
 * milestone use. `progress` is only for showing: how far each logged task has
 * got, and the share of its points that is worth so far. It never completes a
 * task, so nothing that is counted or saved depends on it.
 *
 * With `byLogging`, food earns for recording meals and not for the amount, for
 * plans that must never reward eating less.
 */
export async function readGoalActivity(prisma, userId, days, permissions, { byLogging = false } = {}) {
  if (!days.length) return { completed: {}, progress: {} };
  const range = { gte: days[0].date, lte: days.at(-1).date };
  const keys = new Set(days.flatMap(day => day.tasks.map(task => task.key)));
  const hasFood = permissions.food && FOOD_KEYS.some(key => keys.has(key));
  const hasWorkout = [...keys].some(key => key.startsWith('workout-'));
  const [activity, body, water, food, workouts, openWorkouts, walks, doctorPlans] = await Promise.all([
    permissions.device && keys.has('steps')
      ? prisma.dailyActivityMetric.findMany({ where: { userId, date: range }, select: { date: true, steps: true } }) : [],
    (permissions.body || permissions.device) && (keys.has('steps') || keys.has('sleep'))
      ? prisma.biometricEntry.findMany({
        where: { userId, localDate: range, metric: { in: ['steps', 'sleep_minutes'] },
          ...(permissions.device && permissions.body ? {} : {
            source: permissions.body ? 'manual' : { in: ['healthkit', 'health_connect'] },
          }) },
        select: { localDate: true, metric: true, value: true },
      }) : [],
    permissions.water && keys.has('water')
      ? prisma.waterLog.findMany({ where: { userId, localDate: range }, select: { localDate: true, ml: true } }) : [],
    hasFood ? prisma.foodLog.findMany({
      where: { userId, localDate: range }, select: { localDate: true, slot: true, nutrients: true },
    }) : [],
    hasWorkout ? prisma.workoutSession.findMany({
      where: { userId, localDate: range, ...COUNTED_WORKOUT_WHERE }, select: { localDate: true },
    }) : [],
    hasWorkout ? prisma.workoutSession.findMany({
      where: { userId, localDate: range, endedAt: null, exercises: { some: { sets: { some: { completed: true } } } } },
      select: { localDate: true, exercises: { select: { sets: { select: { completed: true } } } } },
    }) : [],
    keys.has('walk') ? prisma.exerciseRecord.findMany({
      where: {
        userId, type: { in: ['walk', 'walking'] },
        ...(!permissions.device ? { source: { in: ['manual', 'gps_tracker'] } } : {}),
        startedAt: {
          gte: loggingDayStart(range.gte),
          lt: loggingDayStart(shiftDay(range.lte, 1)),
        },
      }, select: { startedAt: true, durationSeconds: true },
    }) : [],
    hasFood ? activeDoctorPlans(prisma, userId, days.map(day => day.date)) : new Map(),
  ]);
  const byDate = new Map(days.map(day => [day.date, {
    steps: 0, sleep: 0, water: 0, workout: 0, openWorkout: null, walkSeconds: 0, food: [],
  }]));
  for (const row of activity) {
    const day = byDate.get(row.date);
    if (day) day.steps = Math.max(day.steps, row.steps ?? 0);
  }
  for (const row of body) {
    const day = byDate.get(row.localDate);
    const key = row.metric === 'sleep_minutes' ? 'sleep' : 'steps';
    if (day) day[key] = Math.max(day[key], Number(row.value));
  }
  for (const row of water) {
    const day = byDate.get(row.localDate);
    if (day) day.water += row.ml;
  }
  for (const row of food) byDate.get(row.localDate)?.food.push(row);
  for (const row of workouts) {
    const day = byDate.get(row.localDate);
    if (day) day.workout++;
  }
  for (const row of openWorkouts) {
    const day = byDate.get(row.localDate);
    const sets = row.exercises.flatMap(exercise => exercise.sets);
    const done = sets.filter(set => set.completed).length;
    if (day && done > (day.openWorkout?.done ?? 0)) day.openWorkout = { done, total: sets.length };
  }
  for (const row of walks) {
    const day = byDate.get(isoDayIST(row.startedAt));
    if (day) day.walkSeconds = Math.max(day.walkSeconds, row.durationSeconds);
  }
  const completed = {};
  const progress = {};
  for (const { date, tasks, nutrition, mealCount } of days) {
    const day = byDate.get(date);
    const totals = day.food.length ? sumFoodLogs(day.food).totals : null;
    const targets = nutrition ? applyDoctorTargets(
      { kcal: nutrition.kcal, proteinG: nutrition.protein }, doctorPlans.get(date),
    ) : {};
    const earned = totals && nutrition ? foodTargetProgress(totals, targets) : {};
    const meals = MAIN_MEALS.filter(slot => day.food.some(log => log.slot === slot)).length;
    const mealTarget = Math.min(MAIN_MEALS.length, mealCount ?? MAIN_MEALS.length);
    const done = [];
    const shown = {};
    const show = (key, points, value, target, ratio = value / target) => {
      shown[key] = { points: partialPoints(points, ratio), value: Math.round(value), target: Math.round(target) };
    };
    for (const { key, amount, points } of tasks) {
      if (key.startsWith('workout-')) {
        if (day.workout > 0) {
          day.workout--;
          done.push(key);
        } else if (day.openWorkout) {
          // Finishing the workout is what completes it, so a full set of sets
          // in a session still open stays just short of the whole.
          const { done: sets, total } = day.openWorkout;
          show(key, points, sets, total, Math.min(sets / total, 0.99));
          day.openWorkout = null;
        }
        continue;
      }
      if (
        (key === 'walk' && day.walkSeconds >= amount * 60) ||
        (key === 'calories' && earned.caloriesMet) ||
        (key === 'protein' && earned.proteinMet) ||
        (['steps', 'sleep', 'water'].includes(key) && day[key] >= amount)
      ) done.push(key);
      if (key === 'walk') {
        if (day.walkSeconds > 0) show(key, points, day.walkSeconds / 60, amount);
      } else if (FOOD_KEYS.includes(key)) {
        if (!totals) continue;
        // A snack alone is still a log, so it is never worth nothing.
        const logged = Math.max(meals, 0.1) / mealTarget;
        if (key === 'meals') show(key, points, meals, mealTarget, logged);
        // The plan counts 90% as reached. Past the target nothing is added.
        else if (key === 'protein' && targets.proteinG > 0) show(key, points, totals.proteinG || 0, targets.proteinG, earned.proteinRatio / 0.9);
        else if (key === 'calories' && targets.kcal > 0) show(key, points, totals.kcal || 0, targets.kcal, byLogging ? logged : earned.kcalRatio / 0.9);
      } else if (['steps', 'sleep', 'water'].includes(key) && day[key] > 0) {
        show(key, points, day[key], amount);
      }
    }
    if (done.length) completed[date] = done;
    if (Object.keys(shown).length) progress[date] = shown;
  }
  return { completed, progress };
}
