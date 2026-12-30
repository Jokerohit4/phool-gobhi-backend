// What a target weight does to a goal plan. Pure; the controller gathers the
// facts. The deficit and every floor come from the ledger's target engine, so
// the plan can never ask for more than the food targets would.
import { addDays, dayString, dayToDate } from '../../utils/sessionDay.js';
import { computeTargets } from '../ledger/targetEngine.js';

export const WEIGHT_BOOST = Object.freeze({ steps: 1000, walkMinutes: 5 });
const MIN_BMI = 18.5;
const KCAL_PER_KG = 7700;

export function weightPlan({
  targetWeightKg, weightKg, heightCm, age, sex, activity,
  hasConcern = false, hasDoctorCalories = false, minKcal = 0, today, maintenanceKcal, plannedNutrition,
}) {
  const none = (status) => ({ status });
  if (!Number.isFinite(weightKg) || weightKg <= 0) return none('needs_details');
  if (targetWeightKg >= weightKg) return none('not_losing');
  if (!Number.isFinite(heightCm) || heightCm <= 0) return none('needs_details');
  if (targetWeightKg / (heightCm / 100) ** 2 < MIN_BMI) return none('underweight');
  if (hasConcern || (Number.isFinite(age) && age < 18)) return none('needs_review');
  if (hasDoctorCalories) return none('doctor_plan');
  // The plan's own calories were already shaped around the person, so the
  // target weight only needs a pace and a date.
  if (plannedNutrition && maintenanceKcal) {
    const planned = maintenanceKcal - plannedNutrition.kcal;
    if (planned < 50) return none('no_safe_deficit');
    const perWeek = (planned * 7) / KCAL_PER_KG;
    return {
      status: 'ok',
      nutrition: plannedNutrition,
      boost: { steps: 0, walkMinutes: 0 },
      weeklyLossKg: Math.round(perWeek * 100) / 100,
      reachBy: dayString(addDays(dayToDate(today), Math.ceil((weightKg - targetWeightKg) / perWeek) * 7)),
    };
  }

  const result = computeTargets(['lose_fat'], { weightKg, heightCm, age, sex, activity });
  if (!result.ok) return none('needs_details');
  const { proteinG: protein, fatG: fat } = result.targets;
  // What the plan itself burns, when known, so the two screens agree.
  const maintenance = maintenanceKcal ?? result.inputs.maintenanceKcal;
  const target = maintenanceKcal
    ? Math.max(maintenance + result.inputs.goalAdjustmentKcal, result.inputs.bmrKcal, sex === 'male' ? 1500 : 1200)
    : result.targets.kcal;
  // Never below what the plan preview will accept for their saved food target.
  const kcal = Math.round(Math.max(target, minKcal));
  // A floor (BMR or the minimum for their sex) can leave no real deficit.
  const deficit = maintenance - kcal;
  if (deficit < 50 || kcal > 4500) return none('no_safe_deficit');
  const weeklyLossKg = (deficit * 7) / KCAL_PER_KG;
  const days = Math.ceil((weightKg - targetWeightKg) / weeklyLossKg) * 7;
  return {
    status: 'ok',
    nutrition: { kcal, protein, fat },
    boost: { ...WEIGHT_BOOST },
    weeklyLossKg: Math.round(weeklyLossKg * 100) / 100,
    reachBy: dayString(addDays(dayToDate(today), days)),
  };
}

// Food targets for a suggested plan when the person has not saved any. Returns
// null unless every input is known, for under-18s, and never cuts calories for
// someone already at the lowest healthy weight.
export function estimateNutrition(type, { weightKg, heightCm, age, sex, activity }) {
  if (!Number.isFinite(weightKg) || !Number.isFinite(heightCm) || heightCm <= 0 || !(age >= 18)) return null;
  const underweight = weightKg / (heightCm / 100) ** 2 < MIN_BMI;
  const goal = type === 'appearance' ? 'build_muscle'
    : type === 'weight' && !underweight ? 'lose_fat' : 'general_health';
  const result = computeTargets([goal], { weightKg, heightCm, age, sex, activity });
  if (!result.ok) return null;
  const { kcal, proteinG: protein, fatG: fat } = result.targets;
  const usable = kcal >= 1200 && kcal <= 4500 && protein <= 400 && fat >= 1 && fat <= 250 &&
    protein * 4 + fat * 9 <= kcal;
  return usable ? { kcal, protein, fat } : null;
}
