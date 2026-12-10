// Condition-aware nutrition targets. PROVISIONAL: NOT CLINICALLY REVIEWED.
//
// A person who told the app they have diabetes or prediabetes gets targets
// shaped for that, instead of the general-population split. Every number below
// is a placeholder chosen to be conservative and to be replaced when a clinical
// partner signs off. That is why:
//
//   * The rules are always on (product decision 2026-12), so the numbers MUST
//     be reviewed by the clinical partner before public release.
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
  // Daily FREE-sugar limit as a share of total energy (4 kcal per gram); the
  // WHO guidance is under 10%. Counts the free sugars of logged foods that have
  // sugar data; foods with unknown sugar are not counted, so the figure can
  // only under-state intake. Sugars inside whole fruit, vegetables and milk are
  // not free sugars, so they count here as zero; the carb share cap covers them.
  maxSugarFraction: { diabetes: 0.1, prediabetes: 0.1 },
  // Never set a limit below this, so a low-calorie target cannot produce an
  // unachievable one.
  minSugarLimitG: 25,
  // Fibre floor in grams a day, raised if the usual per-1000-kcal figure is lower.
  minFibreG: { diabetes: 25, prediabetes: 25 },
  // Largest daily deficit. Applies only to people who report taking medicines
  // for it, because a deficit changes how those medicines behave. null = no
  // extra cap beyond the general safe-pace rule.
  maxDeficitKcalOnMedication: { diabetes: 250, prediabetes: 250 },
});

export const CONDITION_TYPES = Object.freeze(['diabetes', 'prediabetes']);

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

/** Daily sugar limit in whole grams for a stated condition, or null. */
export function sugarLimitG(kcal, clinical) {
  const type = clinical?.conditionType;
  if (!CONDITION_TYPES.includes(type) || !(kcal > 0)) return null;
  const fromEnergy = Math.floor((kcal * CLINICAL_PROVISIONAL.maxSugarFraction[type]) / 4);
  return Math.max(CLINICAL_PROVISIONAL.minSugarLimitG, fromEnergy);
}

/**
 * Reads the two facts the rules need. Best effort: any failure means "no
 * condition", so a read problem can only make targets more general, never
 * block them. Returns null when no condition is stated.
 */
export async function loadClinicalContext({ prisma, userId }) {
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
