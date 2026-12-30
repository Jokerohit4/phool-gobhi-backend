// Everything the plan screen shows beside the editable plan: the energy model,
// micronutrient allowances, a sample day of meals and today so far.
import { microAllowances, FIBRE_G_PER_1000_KCAL } from '../ledger/constants.js';
import { buildDietDay } from '../diet/dietRoutine.js';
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

