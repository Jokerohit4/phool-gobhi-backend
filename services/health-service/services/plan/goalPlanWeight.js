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
  hasConcern = false, hasDoctorCalories = false, minKcal = 0, today,
}) {
  const none = (status) => ({ status });
  if (!Number.isFinite(weightKg) || weightKg <= 0) return none('needs_details');
  if (targetWeightKg >= weightKg) return none('not_losing');
  if (!Number.isFinite(heightCm) || heightCm <= 0) return none('needs_details');
  if (targetWeightKg / (heightCm / 100) ** 2 < MIN_BMI) return none('underweight');
  if (hasConcern || (Number.isFinite(age) && age < 18)) return none('needs_review');
  if (hasDoctorCalories) return none('doctor_plan');

  const result = computeTargets(['lose_fat'], { weightKg, heightCm, age, sex, activity });
  if (!result.ok) return none('needs_details');
  const { proteinG: protein, fatG: fat } = result.targets;
  // Never below what the plan preview will accept for their saved food target.
  const kcal = Math.max(result.targets.kcal, minKcal);
  // A floor (BMR or the minimum for their sex) can leave no real deficit.
  const deficit = result.inputs.maintenanceKcal - kcal;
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
