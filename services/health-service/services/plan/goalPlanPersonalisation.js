import { splitSessions } from './goalPlanSplits.js';
import { addDays, dayString, dayToDate } from '../../utils/sessionDay.js';
import { fitnessGoalsFromBroughtHere } from '../../utils/goalVocabulary.js';

const goalDefaults = {
  weight_loss: 'portions', muscle_gain: 'protein', general_fitness: 'routine',
  flexibility_yoga: 'mobility', sports_training: 'practice', rehabilitation: 'short_sessions',
  whole_health: 'daily_habits', immune_health: 'food_variety', healthy_ageing: 'balance',
  sleep: 'regular_schedule', energy: 'breaks', balanced_eating: 'meal_planning', hydration: 'remember',
  mood_stress: 'unwind', digestion: 'meal_rhythm', daily_movement: 'sitting_breaks',
};

export const GOAL_HABITS = new Set([
  ...Object.values(goalDefaults), 'walking', 'strength', 'endurance', 'balance', 'yoga',
  'speed', 'confidence', 'health_tracking', 'consistency', 'sleep', 'activity',
  'wind_down', 'rested', 'mornings', 'afternoon', 'regular_meals', 'carry_water',
  'track', 'breathing', 'patterns', 'food_patterns', 'fibre', 'steps', 'buddy', 'simple_food',
]);

export const GOAL_WINDOWS = new Set(['morning', 'afternoon', 'evening', 'late_night', 'flexible']);
export const GOAL_DIETS = new Set(['vegetarian', 'eggetarian', 'non_vegetarian', 'vegan', 'jain', 'high_protein', 'keto', 'intermittent_fasting', 'other']);
const frequencies = { one_two: 2, three_four: 3, five_plus: 5 };
const stepTargets = { mostly_seated: 4000, mixed: 5500, mostly_on_feet: 6500, variable_schedule: 4500 };
// A common reference for adults, used only when we lack the details to do better.
const GENERAL_NUTRITION = { kcal: 2000, protein: 60, fat: 65 };
const sleepTargets = { under_five: 360, five_to_six: 390, six_to_seven: 420, seven_to_nine: 480, over_nine: 480, varies: 420 };
const mealFocus = new Set(['portions', 'protein', 'food_variety', 'meal_planning', 'regular_meals', 'meal_rhythm', 'food_patterns', 'fibre']);
const mobilityFocus = new Set(['mobility', 'balance', 'yoga']);

function bounded(value, min, max) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : null;
}

function weekdays(today, count, offset = 0) {
  const first = addDays(dayToDate(today), offset).getUTCDay();
  return Array.from({ length: count }, (_, index) => (first + Math.floor(index * 7 / count)) % 7);
}

const move = (name, sets, reps) => ({ name, sets, reps });
const timed = (name, sets, seconds) => ({ name, sets, seconds });

function starter(location, focus, sets, alternate) {
  if (focus === 'sport') return {
    title: 'Easy sports practice',
    exercises: [timed('Easy warm-up', 1, 60), timed('Practice a familiar drill', sets, 60)],
  };
  if (focus === 'mobility') return {
    title: 'Mobility and balance',
    exercises: [move('Shoulder circles', sets, 6), timed('Supported balance hold', sets, 20)],
  };
  if (location === 'gym') return {
    title: alternate ? 'Gym upper body' : 'Gym full body',
    exercises: alternate
      ? [move('Machine chest press', sets, 8), move('Lat pulldown', sets, 8), move('Seated row', sets, 8)]
      : [move('Leg press', sets, 8), move('Seated row', sets, 8), move('Machine chest press', sets, 8)],
  };
  return {
    title: location === 'elsewhere' ? 'Equipment-free strength'
      : alternate ? 'Home strength and balance' : 'Home strength',
    exercises: alternate
      ? [move('Supported step-up', sets, 6), move('Wall push-up', sets, 8), timed('Supported balance hold', 1, 20)]
      : [move('Chair sit-to-stand', sets, 8), move('Wall push-up', sets, 8), move('Calf raise', sets, 10)],
  };
}

/** The starter session for each place someone can say they train. */
export function placeStarters(sets = 2) {
  const places = { gym: ['gym', 'strength'], home: ['home', 'strength'], outdoors: ['elsewhere', 'strength'], sports: ['sports', 'sport'] };
  return Object.fromEntries(Object.entries(places).map(([key, [location, focus]]) => [key, starter(location, focus, sets, false)]));
}

// Concerns where hard sessions could hurt: these get short, supported movement.
export const NEEDS_GENTLE = /heart|cardiac|chest pain|angina|stroke|surg|operation|injur|fracture|slip.?disc|sciatica|back pain|knee|arthritis|joint|pregnan|breast.?feed|postpartum|dizz|faint|दिल|घुटन|कमर|गर्भ|सर्जरी|चोट|ghutn|kamar|chot|garbh/i;

/** What the person already told us about training, so the screen need not ask. */
export function trainingAnswers(profile) {
  const raw = profile?.trainingLocationPref;
  const place = ['gym', 'fitness_centre'].includes(raw) ||
      (!raw && (profile?.linkedGymId || profile?.homeUnclaimedGymId)) ? 'gym'
    : raw === 'sports' ? 'sports' : raw === 'other' ? 'outdoors' : raw ? 'home' : null;
  return {
    place,
    days: frequencies[profile?.weeklyFrequencyIntent] ?? null,
    // They said they do not want workouts, so switching them on is news.
    declined: profile?.workoutIntent === 'wellness_only' ||
      (!profile?.workoutIntent && profile?.appMode === 'wellness_tracker'),
  };
}

export function suggestGoalPlan({
  profile = {}, health = {}, body = {}, sensitive = {}, quitReason, seed = {}, today,
  hasConfirmedReport = false, includeWellnessGoals = false, estimate, doctorSetsFood = false,
}) {
  const wellness = profile.workoutIntent === 'wellness_only' ||
    (!profile.workoutIntent && profile.appMode === 'wellness_tracker');
  const preferences = (profile.goalPreferences ?? []).filter((entry) => typeof entry === 'string');
  const motivations = health.broughtHere ?? [];
  const diet = health.followsDiet !== false && GOAL_DIETS.has(health.dietType) ? health.dietType : null;
  const fitness = [
    ...(wellness ? [] : profile.fitnessGoals ?? []),
    ...(wellness || includeWellnessGoals ? profile.wellnessFocuses ?? [] : []),
  ];
  const goals = [...new Set([...fitness, ...preferences.filter((key) => ['whole_health', 'immune_health', 'healthy_ageing'].includes(key))])];
  if (!goals.length) {
    goals.push(...fitnessGoalsFromBroughtHere(motivations));
  }
  const requestedPrimary = preferences.find((entry) => entry.startsWith('primary/'))?.slice('primary/'.length);
  const primary = goals.includes(requestedPrimary) ? requestedPrimary : goals[0];
  const type = primary === 'weight_loss' && !wellness ? 'weight' : primary === 'muscle_gain' && !wellness ? 'appearance' : 'routine';
  const habits = new Set(goals.flatMap((key) => {
    const details = preferences.filter((value) => value.startsWith(key + '/')).map((value) => value.split('/')[1]).filter((value) => GOAL_HABITS.has(value));
    return details.length ? details : [goalDefaults[key]].filter(Boolean);
  }));
  if (motivations.includes('stay_consistent')) habits.add('consistency');
  if (quitReason === 'alone' || motivations.includes('find_a_buddy')) habits.add('buddy');
  if (quitReason === 'no_results') habits.add('health_tracking');
  if (quitReason === 'time') habits.add('short_sessions');
  if (diet && ![...habits].some((key) => mealFocus.has(key))) habits.add('meal_planning');
  if (health.whoCooks === 'outside' || health.whoCooks === 'family') habits.add('simple_food');

  const occupied = ['8_to_10', 'over_10', 'irregular'].includes(health.workingHours) || health.occupation === 'shifts';
  const short = occupied || habits.has('short_sessions') || quitReason === 'travelling';
  const birth = typeof profile.dateOfBirth === 'string' ? profile.dateOfBirth.slice(0, 10) : null;
  const age = birth ? Number(today.slice(0, 4)) - Number(birth.slice(0, 4)) -
    (today.slice(5) < birth.slice(5) ? 1 : 0) : null;
  const gettingBack = profile.experienceLevel === 'restarting_after_break';
  const cautious = quitReason === 'injury' || goals.includes('rehabilitation') || (age >= 65 && profile.currentlyWorksOut !== true);
  const experienced = !gettingBack && profile.currentlyWorksOut !== false &&
    profile.trainingTenure !== 'under_3_months' &&
    (profile.experienceLevel === 'experienced' || ['one_to_3_years', 'over_3_years'].includes(profile.trainingTenure));
  const rawLocation = profile.trainingLocationPref;
  const other = String(profile.trainingLocationOther ?? '').toLowerCase();
  const gym = ['gym', 'fitness_centre'].includes(rawLocation) ||
    (rawLocation === 'other' && /\b(gym|weights room)\b/.test(other)) ||
    (!rawLocation && (profile.linkedGymId || profile.homeUnclaimedGymId));
  const gymThrough = typeof profile.gymSubscriptionEndDate === 'string' ? profile.gymSubscriptionEndDate.slice(0, 10) : null;
  const renewal = gym && !profile.linkedGymId && gymThrough && gymThrough < dayString(addDays(dayToDate(today), 9));
  const location = gym && !renewal && quitReason !== 'travelling'
    ? 'gym' : rawLocation === 'sports' ? 'sports'
    : rawLocation === 'other' && !renewal ? 'elsewhere' : 'home';
  const sports = wellness ? [] : (profile.sportsPlayed ?? []).filter((key) => key !== 'other');
  const sport = location === 'sports' || goals.includes('sports_training');
  if (sport || sports.length) habits.add('practice');
  const gentle = (sensitive.concerns ?? []).some((label) => NEEDS_GENTLE.test(String(label)));
  const mobility = cautious || gentle ||
    ([...habits].some((key) => mobilityFocus.has(key)) && !goals.includes('muscle_gain') && !habits.has('strength'));
  const workoutFocus = mobility ? 'mobility' : sport ? 'sport' : 'strength';

  const knownFrequency = frequencies[profile.weeklyFrequencyIntent];
  // A health concern shapes the plan rather than emptying it: fewer, shorter
  // sessions, and only supported movement where effort could do harm.
  const concern = Boolean(sensitive.hasIssue);
  const workoutCount = wellness ? 0 : cautious || gentle ? Math.min(gentle && !cautious ? 3 : 2, knownFrequency ?? 2)
    : concern ? Math.min(3, knownFrequency ?? 3)
    : knownFrequency ?? (experienced ? 3 : 2);
  const usualMinutes = cautious || short || gentle ? 15
    : gettingBack || profile.trainingTenure === 'under_3_months' ? 20
    : experienced ? profile.trainingTenure === 'over_3_years' ? 40 : 35
    : 25;
  const sessionMinutes = concern ? Math.min(20, usualMinutes) : usualMinutes;
  const compatibleSlots = !concern && location === 'gym' && workoutFocus === 'strength' && experienced && !short
    ? (seed.workouts ?? []).filter((slot) => slot.title && slot.exercises?.length) : [];
  const used = new Set();
  const week = splitSessions(location === 'elsewhere' ? 'outdoors' : workoutFocus === 'sport' ? 'sports' : location, 5, {
    gentle: cautious || gentle || workoutFocus === 'mobility',
    sets: gettingBack || short ? 1 : concern || !experienced ? 2 : 3,
  });
  const workouts = weekdays(today, workoutCount, 1).map((weekday, index) => {
    const existing = compatibleSlots.find((slot) => slot.weekday === weekday && !used.has(slot.id));
    if (existing) used.add(existing.id);
    const template = existing ?? week[index % week.length];
    return {
      id: `personal-${index}`, title: template.title, weekday,
      ...(workoutFocus === 'sport' && sports.length ? { sport: sports[index % sports.length] } : {}),
      minutes: existing ? Math.min(existing.minutes, sessionMinutes) : sessionMinutes,
      // A short session keeps the warm-up and three moves.
      exercises: existing || sessionMinutes > 15 ? template.exercises : template.exercises.slice(0, 4),
    };
  });

  const dayPattern = profile.wellnessDayPattern ||
    ({ desk: 'mostly_seated', on_feet: 'mostly_on_feet', shifts: 'variable_schedule' })[health.occupation];
  const walkingFocus = habits.has('walking') || goals.includes('daily_movement') || habits.has('endurance') || habits.has('activity');
  let steps = stepTargets[dayPattern] ?? bounded(seed.steps, 500, 25000) ?? (experienced ? 6500 : 5000);
  if (cautious || gentle) steps = Math.min(steps, 4000);
  const walkCount = cautious ? 2 : gentle ? 3 : walkingFocus ? 4 : wellness && dayPattern === 'variable_schedule' ? 2 : 3;
  const window = GOAL_WINDOWS.has(profile.freeTimeWindow) ? profile.freeTimeWindow
    : occupied || dayPattern === 'variable_schedule' ? 'flexible'
    : habits.has('afternoon') ? 'afternoon' : habits.has('mornings') ? 'morning' : null;
  const weightLossKg = type === 'weight' && Number.isFinite(profile.weightLossTargetKg) &&
    profile.weightLossTargetKg > 0 && profile.weightLossTargetKg <= 350 &&
    (!Number.isFinite(body.weightKg) || body.weightKg - profile.weightLossTargetKg >= 20) ? profile.weightLossTargetKg : null;
  const targetWeight = weightLossKg && Number.isFinite(body.weightKg) && body.weightKg - weightLossKg >= 20
    ? Math.round((body.weightKg - weightLossKg) * 10) / 10 : null;
  const nutrition = seed.nutrition;
  const validNutrition = Number.isInteger(nutrition?.kcal) && nutrition.kcal >= 1200 && nutrition.kcal <= 4500 &&
    Number.isInteger(nutrition.protein) && nutrition.protein >= 1 && nutrition.protein <= 400 &&
    Number.isInteger(nutrition.fat) && nutrition.fat >= 1 && nutrition.fat <= 250 &&
    nutrition.protein * 4 + nutrition.fat * 9 <= nutrition.kcal;
  // Every adult's plan carries food targets; our clinicians review them. Someone
  // who needs care gets numbers that hold their weight, never a calorie cut.
  // A saved target comes first, then an estimate, then a general reference.
  const careful = cautious || Boolean(sensitive.hasIssue);
  const fill = !validNutrition && !doctorSetsFood && !(age < 18);
  const estimated = fill ? estimate?.(careful ? 'routine' : type) ?? null : null;
  const general = fill && !estimated ? GENERAL_NUTRITION : null;
  return {
    primary: primary ?? null,
    draft: {
      type, days: 10, steps, walkDays: weekdays(today, walkCount),
      walkMinutes: cautious || gentle || short || dayPattern === 'mostly_seated' ? 10 : walkingFocus ? 20 : 15,
      waterMl: bounded(seed.waterMl, 500, 4500) ?? 2000,
      sleepMinutes: sleepTargets[profile.wellnessSleepPattern] ?? bounded(seed.sleepMinutes, 240, 720) ?? 420,
      workouts, nutrition: validNutrition ? nutrition : estimated ?? general, targetWeight, weightLossKg,
      priority: type === 'appearance' ? 'strength' : null,
      habits: [...habits].slice(0, 32), window,
      mealCount: bounded(health.mealsPerDay, 2, 5) ?? 3, diet,
    },
    // Return general safety/context flags for this review only. Never copy
    // allergies, medication names, raw concern text or the date of birth into the plan.
    context: {
      wellness, location: wellness ? null : location,
      gymRenewal: Boolean(renewal), short: short || gettingBack,
      clinicianContext: Boolean(sensitive.hasIssue || motivations.includes('doctor_suggested') || quitReason === 'injury'),
      allergyContext: sensitive.allergyStatus === 'has',
      hasConfirmedReport,
      ...(estimated ? { nutritionEstimated: true } : {}),
      ...(general ? { nutritionGeneral: true } : {}),
      ...((estimated || general) && careful ? { nutritionForReview: true } : {}),
    },
  };
}
