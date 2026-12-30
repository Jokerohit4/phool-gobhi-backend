// What a plan burns in a day, so eating and moving can be shown side by side.
// Rest is BMR; a normal day adds what the job involves; only steps beyond that
// job's usual count again, so nobody's walking is counted twice. Pure.
import { bmr, maxDeficitKcal } from '../ledger/targetEngine.js';
import { SAFETY } from '../ledger/constants.js';

export const JOBS = Object.freeze({
  desk: { factor: 1.2, steps: 3000 },
  feet: { factor: 1.4, steps: 6000 },
  field: { factor: 1.6, steps: 9000 },
});
// Net of resting energy, per kg of body weight.
const KCAL_PER_STEP_PER_KG = 0.00057;
const KCAL_PER_WORKOUT_MINUTE_PER_KG = 0.07;
const MIN_BMI = 18.5;
export const MAX_KCAL = 4500;

// Situations where calories are never cut, whatever a model suggests. Kidney
// disease is here because protein and energy need a clinician's numbers.
const NEVER_CUT = /pregnan|breast.?feed|lactat|nursing|anorexi|bulimi|eating disorder|kidney|renal|dialysis|गर्भ|स्तनपान|garbh|doodh pila/i;

export const blocksCalorieCut = (concerns = []) => concerns.some((text) => NEVER_CUT.test(String(text)));

export const underweight = ({ weightKg, heightCm }) =>
  weightKg > 0 && heightCm > 0 && weightKg / (heightCm / 100) ** 2 < MIN_BMI;

export function jobFor({ occupation, dayPattern } = {}) {
  if (occupation === 'field') return 'field';
  if (dayPattern === 'mostly_on_feet' || occupation === 'on_feet') return 'feet';
  return 'desk';
}

export function energyModel({ weightKg, heightCm, age, sex, job = 'desk' }) {
  if (![weightKg, heightCm, age].every((value) => Number.isFinite(value) && value > 0) || !sex) return null;
  const rest = Math.round(bmr({ weightKg, heightCm, age, sex }));
  const floor = sex === 'male' ? SAFETY.kcalFloorMale : sex === 'female' ? SAFETY.kcalFloorFemale : SAFETY.kcalFloorOther;
  return {
    job: JOBS[job] ? job : 'desk',
    restKcal: rest,
    jobs: Object.fromEntries(Object.entries(JOBS).map(([key, value]) =>
      [key, { kcal: Math.round(rest * (value.factor - 1)), steps: value.steps }])),
    kcalPerStep: Math.round(weightKg * KCAL_PER_STEP_PER_KG * 10000) / 10000,
    kcalPerWorkoutMinute: Math.round(weightKg * KCAL_PER_WORKOUT_MINUTE_PER_KG * 100) / 100,
    floorKcal: Math.max(rest, floor),
    maxDeficitKcal: Math.round(maxDeficitKcal(weightKg).value),
  };
}

export function burnKcal(model, draft) {
  const job = model.jobs[draft.job] ?? model.jobs[model.job];
  const extra = draft.walking === false ? 0 : Math.max(0, draft.steps - job.steps) * model.kcalPerStep;
  const minutes = (draft.workouts ?? []).reduce((sum, workout) => sum + workout.minutes, 0);
  return Math.round(model.restKcal + job.kcal + extra + (minutes * model.kcalPerWorkoutMinute) / 7);
}

/** The least a no-cut plan may eat: what it burns, rounded up to ten. */
export const holdingKcal = (model, draft) => Math.min(MAX_KCAL, Math.ceil(burnKcal(model, draft) / 10) * 10);
