// Builds one day of the diet routine for one user.
//
// Same content for everyone; what changes is WHICH options are shown (the
// user's diet type), HOW MUCH (grams scaled to their calorie target) and the
// warnings on each option (their allergies, warn-only like the food log).
// PROVISIONAL, see dietCatalogue.js.

import { FOODS } from '../../prisma/seed/foods.seed.js';
import { allergenWarningsFor } from '../ledger/allergenWarnings.js';
import { DAIRY, FRUITS, JAIN_EXCLUDED, OPTIONS, SLOTS } from './dietCatalogue.js';
import { localiseDay } from './dietText.js';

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
  disclaimer: 'This is general food guidance, not medical advice. It never changes any medicine: follow your doctor on that.',
};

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
  foodIds = new Map(), targets = null, lang = 'en',
}) {
  const idx = dayIndexOf(day);
  if (idx == null) return null;
  const cls = dietClassFor(dietType);
  const scale = scaleFor(targetKcal);
  const info = DAYS[idx];
  const slots = SLOTS.map((slot) => {
    const pool = OPTIONS.filter((o) => o.slot === slot.key && eligible(o, cls));
    const take = Math.min(pool.length, slot.key === 'early_morning' ? 3 : OPTIONS_PER_SLOT);
    // Step through the pool by a number that shares no factor with its size, so
    // a different window of options turns up on each of the seven days.
    const step = coprimeStep(pool.length);
    const picked = [];
    for (let i = 0; i < take; i++) picked.push(pool[(idx * step + i) % pool.length]);
    return { ...slot, logSlot: LOG_SLOT[slot.key], options: picked.map((o) => render(o, scale, allergies, foodIds)) };
  });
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
    notes: ['pick_one', ...(cls === 'jain' ? ['jain'] : []), 'disclaimer'].map((k) => NOTE_TEXT[k]),
    noteKeys: ['pick_one', ...(cls === 'jain' ? ['jain'] : []), 'disclaimer'],
    slots,
  };
  return localiseDay(result, lang);
}
