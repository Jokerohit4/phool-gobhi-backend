// Condition-aware nutrition targets. PROVISIONAL: NOT CLINICALLY REVIEWED.
//
// A person who told the app they have diabetes or prediabetes gets targets
// shaped for that, instead of the general-population split. Every number below
// is a placeholder chosen to be conservative and to be replaced when a clinical
// partner signs off. That is why:
//
//   * The whole thing is OFF unless CLINICAL_NUTRITION_RULES=on. Do not enable
//     it in production before the numbers have been reviewed.
//   * All thresholds live in this one object, so a reviewer reads one place.
//   * Each target row records what was applied (`inputs.clinical`), with
//     RULES_VERSION, so a later retune never rewrites how an old target was made.
//
// What this does NOT do, by design: it never suggests, names, doses or times a
// medicine, and it never tells anyone to change one. Taking a medicine is used
// only as a reason to be MORE cautious about a calorie deficit. The fixed
// "check with your doctor" note is the only medicine-related text.

export const CLINICAL_RULES_VERSION = 'provisional-1';

export const CLINICAL_PROVISIONAL = Object.freeze({
  // Carbohydrate share of total energy. Targets above this are pulled down and
  // the freed energy goes to fat (still capped by maxFatFraction).
  maxCarbFraction: { diabetes: 0.45, prediabetes: 0.45 },
  maxFatFraction: 0.35,
  // Fibre floor in grams a day, raised if the usual per-1000-kcal figure is lower.
  minFibreG: { diabetes: 25, prediabetes: 25 },
  // Largest daily deficit. Applies only to people who report taking medicines
  // for it, because a deficit changes how those medicines behave. null = no
  // extra cap beyond the general safe-pace rule.
  maxDeficitKcalOnMedication: { diabetes: 250, prediabetes: 250 },
});

export const CONDITION_TYPES = Object.freeze(['diabetes', 'prediabetes']);

export function clinicalRulesEnabled(env = process.env) {
  return String(env.CLINICAL_NUTRITION_RULES || '').toLowerCase() === 'on';
}

/** Cap on a requested deficit (negative kcal), or null when none applies. */
export function deficitCapKcal(clinical) {
  if (!clinical || !CONDITION_TYPES.includes(clinical.conditionType) || !clinical.onMedication) return null;
  return CLINICAL_PROVISIONAL.maxDeficitKcalOnMedication[clinical.conditionType] ?? null;
}

/**
 * Reshapes a macro split for a stated condition. Pure; returns the new split
 * and a list of what changed so the target can explain itself.
 */
export function shapeMacros({ kcal, proteinG, carbsG, fatG, fibreG }, clinical) {
  const type = clinical?.conditionType;
  if (!CONDITION_TYPES.includes(type)) return { macros: { carbsG, fatG, fibreG }, applied: [] };
  const rules = CLINICAL_PROVISIONAL;
  const applied = [];
  let carbs = carbsG;
  let fat = fatG;
  let fibre = fibreG;

  const carbCap = Math.floor((kcal * rules.maxCarbFraction[type]) / 4);
  if (carbs > carbCap) {
    const freedKcal = (carbs - carbCap) * 4;
    carbs = carbCap;
    const fatCap = Math.floor((kcal * rules.maxFatFraction) / 9);
    fat = Math.min(fatCap, fat + Math.round(freedKcal / 9));
    applied.push('carbs_capped');
  }
  if (fibre < rules.minFibreG[type]) {
    fibre = rules.minFibreG[type];
    applied.push('fibre_raised');
  }
  return { macros: { carbsG: carbs, fatG: fat, fibreG: fibre }, applied };
}

/**
 * Reads the two facts the rules need. Best effort: any failure means "no
 * condition", so a read problem can only make targets more general, never
 * block them. Returns null when the feature is off or nothing applies.
 */
export async function loadClinicalContext({ prisma, userId, env = process.env }) {
  if (!clinicalRulesEnabled(env)) return null;
  try {
    const [guidance, profile] = await Promise.all([
      prisma.guidanceProfile?.findUnique({ where: { userId }, select: { hasCondition: true, conditionType: true } }),
      prisma.healthProfile?.findUnique({ where: { userId }, select: { medicationsStatus: true } }),
    ]);
    if (guidance?.hasCondition !== true || !CONDITION_TYPES.includes(guidance.conditionType)) return null;
    return { conditionType: guidance.conditionType, onMedication: profile?.medicationsStatus === 'has' };
  } catch {
    return null;
  }
}
