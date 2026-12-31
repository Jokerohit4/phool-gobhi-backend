// Everything the plan screen shows beside the editable plan: the energy model,
// micronutrient allowances, a sample day of meals and today so far.
import { microAllowances, FIBRE_G_PER_1000_KCAL } from '../ledger/constants.js';
import { BASELINE_KCAL, buildDietDay } from '../diet/dietRoutine.js';
import { loadUserAllergies } from '../profileFacts.js';
import { getDayTotals } from '../ledger/nutritionService.js';
import { addDays, dayString, dayToDate } from '../../utils/sessionDay.js';

const MEAL_SLOTS = ['breakfast', 'lunch', 'evening', 'dinner'];

export function micros({ sex, age, kcal }) {
  return {
    ...microAllowances(sex, age),
    fibre: kcal ? Math.round((kcal / 1000) * FIBRE_G_PER_1000_KCAL) : 30,
    vitaminD: 600, vitaminB12: 2.2, iodine: 140, sodiumMax: 2000, addedSugarMax: 25,
  };
}

/** Two days of meals from the reviewed diet catalogue, allergens left out. */
export function sampleDays({ today, diet, kcal, allergies, lang }) {
  return [0, 1].map((offset) => {
    const day = buildDietDay({
      day: dayString(addDays(dayToDate(today), offset)), dietType: diet, targetKcal: kcal, allergies, lang,
    });
    return (day?.slots ?? []).filter((slot) => MEAL_SLOTS.includes(slot.key) && slot.options.length)
      .map((slot) => ({ slot: slot.key, title: slot.title, name: slot.options[0].name, kcal: Math.round(slot.options[0].totals.kcal) }));
  }).filter((meals) => meals.length);
}

// Which meals a day of N is made of, and each one's share of the day.
const MEAL_PLANS = {
  2: [['breakfast', 0.45], ['dinner', 0.55]],
  3: [['breakfast', 0.3], ['lunch', 0.4], ['dinner', 0.3]],
  4: [['breakfast', 0.25], ['lunch', 0.35], ['evening', 0.1], ['dinner', 0.3]],
  5: [['breakfast', 0.22], ['mid_morning', 0.1], ['lunch', 0.32], ['evening', 0.1], ['dinner', 0.26]],
};

/** The same two sample days, laid out for two to five meals. */
export function mealsByCount({ today, diet, kcal, allergies, lang }) {
  const built = [0, 1].map((offset) => {
    const day = dayString(addDays(dayToDate(today), offset));
    const at = (targetKcal) => buildDietDay({ day, dietType: diet, targetKcal, allergies, lang })?.slots ?? [];
    return { base: at(null), at };
  });
  return Object.fromEntries(Object.entries(MEAL_PLANS).map(([count, plan]) => [count, built.map(({ base, at }) =>
    plan.flatMap(([key, share]) => {
      const usual = base.find((slot) => slot.key === key)?.options[0]?.totals.kcal;
      if (!usual) return [];
      // Portions are sized to this meal's share, as far as the catalogue allows.
      const slot = at(BASELINE_KCAL * ((kcal * share) / usual)).find((entry) => entry.key === key);
      return [{ slot: key, title: slot.title, name: slot.options[0].name, kcal: Math.round(slot.options[0].totals.kcal) }];
    })).filter((meals) => meals.length)]));
}

export async function todaySoFar(prisma, userId, today, { restKcal, includeFood, now = new Date() }) {
  // Nice to show, never worth failing the plan over.
  const [food, activity] = await Promise.all([
    (async () => includeFood ? getDayTotals(prisma, userId, today) : null)().catch(() => null),
    (async () => prisma.dailyActivityMetric.findUnique({ where: { userId_date: { userId, date: today } }, select: { activeCalories: true } }))().catch(() => null),
  ]);
  const eaten = Math.round(Number(food?.totals?.kcal ?? food?.kcal ?? 0));
  const active = activity?.activeCalories;
  // Share of the day gone in India, so rest is only counted up to now.
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return {
    eaten: eaten > 0 ? eaten : null,
    burned: active != null && restKcal ? Math.round(active + (restKcal * minutes) / 1440) : null,
  };
}

export async function safeAllergies(prisma, userId) {
  // Unknown allergies must not turn into a meal suggestion.
  return loadUserAllergies({ prisma, userId }).catch(() => null);
}

