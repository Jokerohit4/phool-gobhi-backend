// What a plan cannot be built without, and everything we know that goes into it.
import { warnFailure } from '../../utils/logger.js';

const GENDERS = ['male', 'female', 'other'];

/** The answers still needed, in the order the app asks for them. */
export function missingDetails({ profile, health, heightCm, weightKg, healthAnswered, wantsWorkouts, place, days }) {
  const trainingKnown = profile.workoutIntent != null || profile.currentlyWorksOut != null ||
    profile.trainingLocationPref != null || profile.weeklyFrequencyIntent != null || place != null ||
    profile.appMode === 'wellness_tracker';
  return [
    ['gender', GENDERS.includes(profile.gender)],
    ['dob', Boolean(profile.dateOfBirth)],
    ['height', heightCm != null],
    ['weight', weightKg != null],
    ['job', health?.occupation != null || profile.wellnessDayPattern != null],
    ['workout', trainingKnown],
    ['place', !wantsWorkouts || place != null],
    ['days', !wantsWorkouts || days != null],
    ['diet', health?.dietType != null || health?.followsDiet === false],
    ['allergy', health?.allergyStatus === 'none' || health?.allergyStatus === 'has'],
    ['health', healthAnswered],
  ].filter(([, known]) => !known).map(([name]) => name);
}

// Row bookkeeping and identifiers. Everything else about the person goes.
const DROPPED = new Set(['id', 'userId', 'createdAt', 'updatedAt', 'syncedAt', 'coinKeys', 'basicsAnsweredAt']);
const clean = (value) => {
  if (Array.isArray(value)) return value.map(clean);
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value.toNumber === 'function') return value.toNumber();
  return Object.fromEntries(Object.entries(value)
    .filter(([key, entry]) => !DROPPED.has(key) && entry != null).map(([key, entry]) => [key, clean(entry)]));
};

/** Every source is optional: one that fails leaves only itself out. */
export async function gatherContext(prisma, userId, { profile, consents, food }) {
  const read = async (allowed, query) => {
    if (!allowed) return undefined;
    try {
      const value = await query();
      return value == null || (Array.isArray(value) && !value.length) ? undefined : clean(value);
    } catch (error) {
      warnFailure('goal_plan_context_failed', error);
      return undefined;
    }
  };
  const { health, biometric, nutrition } = consents;
  const [healthProfile, conditions, injuries, medications, measurements, activity, goal, journey, meals] = await Promise.all([
    read(health, () => prisma.healthProfile.findUnique({ where: { userId } })),
    read(health, () => prisma.healthCondition.findMany({ where: { userId, source: 'user_stated' }, select: { label: true } })),
    read(health, () => prisma.injuryRestriction.findMany({ where: { userId }, take: 20 })),
    read(health, () => prisma.medicationReminder.findMany({ where: { userId, active: true }, select: { name: true, times: true } })),
    read(biometric, () => prisma.biometricEntry.findMany({
      where: { userId }, orderBy: { localDate: 'desc' }, take: 60,
      select: { metric: true, value: true, unit: true, localDate: true },
    })),
    read(true, () => prisma.dailyActivityMetric.findMany({ where: { userId }, orderBy: { date: 'desc' }, take: 14 })),
    read(true, () => prisma.healthGoal.findUnique({ where: { userId } })),
    read(true, () => prisma.journeyProgress.findUnique({ where: { userId } })),
    read(nutrition, () => food()),
  ]);
  return clean({
    profile, healthProfile, conditions, injuries, medications, measurements,
    recentActivity: activity, goal, journey, recentFood: meals,
  });
}
