// Builds one day of the diet routine for one user.
//
// Same content for everyone; what changes is WHICH options are shown (the
// user's diet type), HOW MUCH (grams scaled to their calorie target) and the
// warnings on each option (their allergies, warn-only like the food log).
// PROVISIONAL, see dietCatalogue.js.

import { FOODS } from '../../prisma/seed/foods.seed.js';
import { allergenWarningsFor } from '../ledger/allergenWarnings.js';
import { DAIRY, FRUITS, JAIN_EXCLUDED, OPTIONS, SLOTS } from './dietCatalogue.js';
import { localiseDay, localiseFood, localiseGroup } from './dietText.js';
import { aggregate } from './shoppingList.js';

export const DIET_ROUTINE_VERSION = 'provisional-1';
// The average day in the catalogue, in kcal. Portions scale by target / this.
export const BASELINE_KCAL = 1455;
export const MIN_SCALE = 0.8;
export const MAX_SCALE = 1.4;
const OPTIONS_PER_SLOT = 4;

const FOOD_BY_NAME = new Map(FOODS.map((f) => [f.name, f]));

export const DAYS = [
  { theme: 'Steady start', focus: 'Build the routine: eat at fixed times and walk after meals.', movement: 'Walk 10 to 15 minutes after lunch and dinner.', habit: 'Keep a water bottle with you and finish it by evening.' },
  { theme: 'Protein and fibre', focus: 'Put protein and vegetables on every plate before the grains.', movement: 'A 30 minute brisk walk, or a strength session if you do them.', habit: 'Eat the salad and dal first, the roti last.' },
  { theme: 'Move more', focus: 'Break up sitting: stand and walk for 3 minutes every hour.', movement: 'Strength session (20 to 30 minutes) or yoga, plus the after-meal walks.', habit: 'Set an hourly reminder to stand up.' },
  { theme: 'Mind the drinks', focus: 'No sugary drinks today: water, unsweetened tea or coffee, buttermilk.', movement: 'Walk 10 to 15 minutes after each main meal.', habit: 'Read the label on anything packaged before you eat it.' },
  { theme: 'Rest and sleep', focus: 'Protect sleep: dinner early, screens off an hour before bed.', movement: 'A gentle walk or stretching. Easy day.', habit: 'Be in bed by the same time every night this week.' },
  { theme: 'Plan the week', focus: 'Shop and prep so the healthy option is the easy one.', movement: 'A longer walk (40 to 45 minutes), outdoors if you can.', habit: 'Soak sprouts and chop vegetables for the next two days.' },
  { theme: 'Review and reset', focus: 'Look back at your logs, note what worked, forgive what did not.', movement: 'Active day of your choice: a walk, a game, a swim, a cycle ride.', habit: 'Check your weekly summary and pick one thing to improve next week.' },
];

/** Monday = 0 ... Sunday = 6, for a 'YYYY-MM-DD' day (no time zone involved). */
export function dayIndexOf(isoDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay ?? ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(d.getTime()) || d.getUTCMonth() !== +m[2] - 1) return null;
  return (d.getUTCDay() + 6) % 7;
}

// Both vocabularies: the health profile says vegetarian / eggetarian /
// non_vegetarian, the ledger setup says veg / egg / non_veg.
const DIET_CLASS = {
  vegetarian: 'veg', veg: 'veg', jain: 'jain', vegan: 'vegan', eggetarian: 'egg', egg: 'egg',
  non_vegetarian: 'non_veg', non_veg: 'non_veg',
};
/** The kind of options this profile can see. Unknown or other diets see all. */
export function dietClassFor(dietType) {
  return DIET_CLASS[dietType] ?? 'non_veg';
}

/** Every food name the catalogue uses, for resolving them to database ids. */
export function optionFoodNames() {
  return [...new Set(OPTIONS.flatMap((o) => o.items.map((i) => i.food)))];
}

export function isDairyFree(option) {
  return !option.items.some((i) => DAIRY.has(i.food));
}

export function isJainSafe(option) {
  return !option.items.some((i) => JAIN_EXCLUDED.has(i.food));
}

export function eligible(option, cls) {
  if (cls === 'non_veg') return true;
  if (cls === 'egg') return option.diet !== 'non_veg';
  if (option.diet !== 'veg') return false;
  if (cls === 'vegan') return isDairyFree(option);
  if (cls === 'jain') return isJainSafe(option);
  return true;
}

function coprimeStep(n) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  for (let s = 2; s < n; s++) if (gcd(s, n) === 1) return s;
  return 1;
}

export function scaleFor(targetKcal) {
  const k = Number(targetKcal);
  if (!Number.isFinite(k) || k <= 0) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round((k / BASELINE_KCAL) * 100) / 100));
}

function scaledGrams(item, scale) {
  const food = FOOD_BY_NAME.get(item.food);
  // Water, tea and coffee carry no energy: scaling them is meaningless.
  if (!food || food.kcal < 5 || scale === 1) return item.grams;
  const step = item.grams >= 50 ? 5 : 1;
  return Math.max(step, Math.round((item.grams * scale) / step) * step);
}

export function optionTotals(option, scale = 1) {
  const t = { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0, fibreG: 0 };
  for (const item of option.items) {
    const food = FOOD_BY_NAME.get(item.food);
    if (!food) continue;
    const s = scaledGrams(item, scale) / 100;
    t.kcal += food.kcal * s; t.proteinG += food.proteinG * s; t.carbsG += food.carbsG * s;
    t.fatG += food.fatG * s; t.fibreG += food.fibreG * s;
  }
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v * 10) / 10]));
}

// Which meal slot of the food log each routine slot is filed under.
export const LOG_SLOT = {
  early_morning: 'snack', breakfast: 'breakfast', mid_morning: 'snack', lunch: 'lunch', evening: 'snack', dinner: 'dinner',
};

export const NOTE_TEXT = {
  pick_one: 'Pick one option for each meal. You do not need to eat every option.',
  jain: 'Cook without onion, garlic, potato, carrot and other root vegetables. Only options that avoid them are shown.',
  goal_build_muscle: 'Your goal is building muscle, so these options lean towards protein. Try to have some protein at every meal.',
  goal_recomp: 'Your goal is more muscle and less fat, so these options lean towards protein. Try to have some protein at every meal.',
  goal_lose_fat: 'Your goal is losing fat, so these options lean towards filling, lighter meals. Do not skip meals to speed it up.',
  goal_endurance: 'Your goal is endurance. Eat enough through the day to fuel your training, and have a protein snack after a hard session.',
  disclaimer: 'This is general food guidance, not medical advice. It never changes any medicine: follow your doctor on that.',
};

// The first of the user's goals that shapes the choice of options. The other
// goals (general health, a doctor's plan) leave the options as they are.
const GOAL_NOTE = { build_muscle: 'goal_build_muscle', recomp: 'goal_recomp', lose_fat: 'goal_lose_fat', endurance: 'goal_endurance' };

export function goalKeyFor(goals) {
  return (goals ?? []).find((g) => GOAL_NOTE[g]) ?? null;
}

/**
 * Orders a slot's options best-first for a goal. Muscle goals favour protein
 * per calorie; fat loss favours the lowest calories per gram (volume). Other
 * goals keep the catalogue order.
 */
export function rankForGoal(pool, goal) {
  if (goal !== 'build_muscle' && goal !== 'recomp' && goal !== 'lose_fat') return pool;
  const score = (o) => {
    const t = optionTotals(o, 1);
    if (goal === 'lose_fat') {
      const grams = o.items.reduce((s, i) => s + i.grams, 0) || 1;
      return -(t.kcal / grams);
    }
    return t.proteinG / (t.kcal || 1);
  };
  return pool.map((o, i) => ({ o, i, s: score(o) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.o);
}

/**
 * The allergies an option may touch, from every food in it. Suggestions are
 * filtered on this (the food log only warns), so an option that might hurt
 * someone is never offered. A food the catalogue does not know is skipped
 * here: dietCatalogue tests guarantee every option item exists.
 */
export function optionAllergenHits(option, allergies) {
  if (!allergies?.length) return [];
  const hits = new Set();
  for (const item of option.items) {
    const food = FOOD_BY_NAME.get(item.food);
    if (food) for (const hit of allergenWarningsFor(food, allergies)) hits.add(hit);
  }
  return [...hits];
}

function render(option, scale, allergies, foodIds) {
  const near = Math.abs(scale - 1) <= 0.08;
  const warnings = new Set();
  for (const item of option.items) {
    const food = FOOD_BY_NAME.get(item.food);
    if (food) for (const w of allergenWarningsFor(food, allergies)) warnings.add(w);
  }
  return {
    id: option.id,
    name: option.name,
    diet: option.diet,
    items: option.items.map((i) => ({
      food: i.food,
      foodItemId: foodIds.get(i.food) ?? null,
      grams: scaledGrams(i, scale),
      // A household measure only holds at the catalogue portion.
      label: near ? i.label : null,
    })),
    totals: optionTotals(option, scale),
    hasFruit: option.items.some((i) => FRUITS.has(i.food)),
    allergenWarnings: [...warnings],
  };
}

/**
 * One day of the routine. `day` is a 'YYYY-MM-DD' string (the user's local
 * day); `dietType` a healthProfile dietType; `targetKcal` the user's current
 * calorie target or null; `allergies` their allergy list; `clinical` the
 * loadClinicalContext result (null unless diabetes or prediabetes).
 */
export function buildDietDay({
  day, dietType = null, targetKcal = null, allergies = [], clinical = null, sugarLimitG = null,
  foodIds = new Map(), targets = null, lang = 'en', goals = [],
}) {
  const idx = dayIndexOf(day);
  if (idx == null) return null;
  const cls = dietClassFor(dietType);
  const scale = scaleFor(targetKcal);
  const info = DAYS[idx];
  const goal = goalKeyFor(goals);
  const slots = SLOTS.map((slot) => {
    let pool = OPTIONS.filter((o) => o.slot === slot.key && eligible(o, cls));
    // Allergens: leave out anything that may contain one. If that empties the
    // slot, say so rather than offering the risky options with a warning.
    const eligibleCount = pool.length;
    if (allergies?.length) pool = pool.filter((o) => optionAllergenHits(o, allergies).length === 0);
    if (!pool.length) {
      return { ...slot, logSlot: LOG_SLOT[slot.key], options: [], noSafeOptions: eligibleCount > 0 };
    }
    const take = Math.min(pool.length, slot.key === 'early_morning' ? 3 : OPTIONS_PER_SLOT);
    // Lean towards the goal without losing variety: drop only the weakest third
    // of a roomy pool, and never go below what a slot needs.
    if (goal && slot.key !== 'early_morning' && pool.length > take * 2) {
      pool = rankForGoal(pool, goal).slice(0, Math.max(take * 2, Math.ceil((pool.length * 2) / 3)));
    }
    // Step through the pool by a number that shares no factor with its size, so
    // a different window of options turns up on each of the seven days.
    const step = coprimeStep(pool.length);
    const picked = [];
    for (let i = 0; i < take; i++) picked.push(pool[(idx * step + i) % pool.length]);
    return { ...slot, logSlot: LOG_SLOT[slot.key], options: picked.map((o) => render(o, scale, allergies, foodIds)) };
  });
  const noteKeys = ['pick_one', ...(goal ? [GOAL_NOTE[goal]] : []), ...(cls === 'jain' ? ['jain'] : []), 'disclaimer'];
  const result = {
    version: DIET_ROUTINE_VERSION,
    day,
    dayIndex: idx,
    theme: info.theme,
    focus: info.focus,
    movement: info.movement,
    habit: info.habit,
    dietClass: cls,
    scale,
    targetKcal: Number(targetKcal) > 0 ? Number(targetKcal) : null,
    sugarLimitG,
    // The day's calorie and nutrient targets, so the user can see what the
    // options add up to. Present for everyone with a target, not just those
    // with a condition.
    targets,
    conditionAware: Boolean(clinical),
    goal,
    notes: noteKeys.map((k) => NOTE_TEXT[k]),
    noteKeys,
    slots,
  };
  return localiseDay(result, lang);
}

const DAY_MS = 86400000;
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The Monday-to-Sunday week containing `day`: a compact overview (the first
 * option of each meal is the suggested pick) plus a shopping list for those
 * picks. Takes the same inputs as buildDietDay.
 */
export function buildDietWeek({ day, lang = 'en', ...rest }) {
  const idx = dayIndexOf(day);
  if (idx == null) return null;
  const start = Date.parse(`${day}T00:00:00Z`) - idx * DAY_MS;
  const english = Array.from({ length: 7 }, (_, i) => buildDietDay({ ...rest, day: isoOf(start + i * DAY_MS), lang: 'en' }));
  const picks = english.flatMap((d) => d.slots.flatMap((s) => (s.options[0]?.items ?? []).map((i) => ({ food: i.food, grams: i.grams }))));
  const groups = aggregate(picks).map((g) => localiseGroup(g, lang));
  const days = english.map((d) => {
    const local = localiseDay(d, lang);
    return {
      day: d.day,
      dayIndex: d.dayIndex,
      theme: local.theme,
      focus: local.focus,
      slots: local.slots.map((s) => ({
        key: s.key,
        title: s.title,
        pick: s.options[0] ? { id: s.options[0].id, name: s.options[0].name, kcal: s.options[0].totals.kcal } : null,
      })),
    };
  });
  return {
    version: DIET_ROUTINE_VERSION,
    weekStart: isoOf(start),
    days,
    shoppingList: { basedOn: 'first_option', groups },
  };
}

export { localiseFood };
