import {
  ACTIVITY_FACTORS,
  FAT_FRACTION,
  FIBRE_G_PER_1000_KCAL,
  GOAL_KCAL_ADJUSTMENT,
  PROTEIN_PER_KG,
  SAFETY,
  WATER_ML_PER_KG,
  WATER_ML_WORKOUT_ADDEND,
  microAllowances,
  roundTo,
} from './constants.js';
import { CLINICAL_RULES_VERSION, deficitCapKcal, shapeMacros, sugarLimitG } from './clinicalAdjustments.js';

// Mifflin-St Jeor. The equation chosen over Harris-Benedict because it was
// derived on a wider age range and is the formula the sports-nutrition
// literature actually uses for people who train, which is this app's user.
//
// It needs height, weight, age and sex. A user who skipped any of them gets
// NO calorie target rather than a guessed one — see resolveInputs, which is
// the honest version of "we need this before we can tell you a number".
export function bmr({ weightKg, heightCm, age, sex }) {
  const base = 10 * weightKg + 6.25 * heightCm - 5 * age;
  return sex === 'female' ? base - 161 : base + 5;
}

// The goal adjustment, constrained by the kg/week cap.
//
// The cap is the interesting part. A fat-loss goal of -500 kcal is fine for
// most adults and reckless for a 45 kg woman — it works out to more than 1%
// of body weight a week, which is the threshold the plan states it will never
// cross. So the deficit is capped as a fraction of body weight and the
// shortfall is reported in `inputs.clampedFrom`, which is what lets the
// targets screen say "we asked for 400 and gave you 300 because 400 would be
// faster than is safe" instead of quietly returning a different number than
// the formula's nominal output.
// The largest daily deficit this engine will ask anyone to run, and which of
// the two rules set it.
//
// Exported on its own because it is the safety function: it is worth testing
// directly at every weight, rather than only through a goal that happens to ask
// for more than the answer. The nominal adjustment is -400 kcal, so for any
// adult above ~36 kg neither bound binds and this value is not exercised at all
// by the goal path — which is precisely why the old formula could be wrong at
// 200 kg without a test noticing.
export function maxDeficitKcal(weightKg) {
  const absolute = (SAFETY.maxWeeklyLossKg * 7700) / 7;
  const proportional =
    (SAFETY.maxWeeklyLossFractionOfBodyWeight * weightKg * 7700) / 7;
  return {
    value: Math.min(absolute, proportional),
    // Tie goes to the proportional bound, because that is the one describing
    // this specific user's scale rather than a universal ceiling. Reporting the
    // tighter of two equal numbers as the looser would be the more confusing
    // of the two claims.
    rule:
      proportional <= absolute
        ? 'max_weekly_loss_pct_body_weight'
        : 'max_weekly_loss_0.75kg',
  };
}

/**
 * Normalises whatever the caller has into an ordered, de-duplicated goal list.
 *
 * Accepts a bare string because every existing caller, fixture and test passes
 * one, and a scalar is the single-goal case of a set. Normalising here rather
 * than at the intake boundary means a caller that reaches the engine with the
 * wrong shape gets the same defensive treatment instead of the `|| [0, 0]`
 * silent fallback that used to turn an unrecognised goal into maintenance
 * calories.
 */
export function normaliseGoals(goals) {
  const list = Array.isArray(goals) ? goals : [goals];
  const seen = new Set();
  const out = [];
  for (const g of list) {
    if (typeof g !== 'string' || !GOAL_KCAL_ADJUSTMENT[g] || seen.has(g)) continue;
    seen.add(g);
    out.push(g);
  }
  return out;
}

/**
 * Which of several goals sets the protein target, and why that one.
 *
 * Protein is NOT summed and NOT maxed across goals. Maxing the bounds would
 * give `build_muscle` (1.6-2.2) plus `general_health` (1.0-1.2) a target of
 * 1.6-2.2 g/kg — a range wider than either goal asked for, and one that reads
 * as though both goals had a say. Summing would be worse: 3.6 g/kg is a
 * competitive bodybuilder's intake prescribed to someone who asked to "feel
 * better day to day".
 *
 * So the single most DEMANDING goal decides, ranked by the bottom of its range.
 * That is one goal's actual published range, so the number stays defensible,
 * and the tie-break is the user's own ordering — which is why the intake
 * preserves it rather than sorting.
 */
export function proteinSourceFor(goals) {
  let best = null;
  let bestMin = -Infinity;
  for (const g of goals) {
    const range = PROTEIN_PER_KG[g];
    if (!range) continue;
    if (range[0] > bestMin) {
      bestMin = range[0];
      best = g;
    }
  }
  return best;
}

// Returns the adjustment to apply, the one the formula asked for, and which
// bound (if any) reduced it.
//
// The adjustment is the SUM of every selected goal's midpoint, then clamped
// exactly as a single goal's would be. Summing is what makes multiple goals
// mean something rather than being decorative: `build_muscle` +200 and
// `lose_fat` -400 nets to -200, which is a recomposition-shaped target the user
// asked for by naming both halves of it.
//
// The clamp is why summing is safe. A set like `lose_fat` + `recomp` +
// `general_health` asks for -450, and that -450 goes through maxDeficitKcal
// below exactly as a lone `lose_fat` does — so the number of goals a person
// ticks cannot buy them a deficit the safe-pace rule would have refused. The
// requested figure is still reported separately, because "we asked for 450 and
// gave you 300" and "we gave you 300" are different messages and only one of
// them is true.
export function goalAdjustmentKcal(goals, weightKg) {
  const list = normaliseGoals(goals);
  const perGoal = list.map((g) => {
    const [min, max] = GOAL_KCAL_ADJUSTMENT[g] || [0, 0];
    return { goal: g, kcal: Math.round((min + max) / 2) };
  });

  const requested = perGoal.reduce((sum, g) => sum + g.kcal, 0);
  let value = requested;
  let clampedBy = null;

  if (requested < 0) {
    const { value: maxDeficit, rule } = maxDeficitKcal(weightKg);
    if (Math.abs(requested) > maxDeficit) {
      value = -Math.round(maxDeficit);
      clampedBy = rule;
    }
  }

  return { value, requested, clampedBy, perGoal };
}

// Validates and normalises the inputs, returning null-safe values plus the
// list of what is missing.
//
// Missing height/age/sex is a hard stop for the calorie chain but NOT for the
// plan: someone who declined to give their height can still get a plan with
// doctor items ticked and workouts logged, which is most of the score. A
// health feature that refuses to work at all because one intake field was
// skipped is a health feature that gets deleted.
export function resolveInputs({ weightKg, heightCm, age, sex, activity, hasWorkoutToday }) {
  const missing = [];
  const w = Number(weightKg);
  const h = Number(heightCm);
  const a = Number(age);

  if (!Number.isFinite(w) || w <= 0) missing.push('weight');
  if (!Number.isFinite(h) || h <= 20) missing.push('height');
  if (!Number.isFinite(a) || a <= 12 || a > 100) missing.push('age');
  if (!['male', 'female', 'other'].includes(sex)) missing.push('sex');
  if (!ACTIVITY_FACTORS[activity]) missing.push('activity');

  return {
    ok: missing.length === 0,
    missing,
    weightKg: Number.isFinite(w) && w > 0 ? w : null,
    heightCm: Number.isFinite(h) && h > 20 ? h : null,
    age: Number.isFinite(a) && a > 12 && a <= 100 ? a : null,
    sex: ['male', 'female', 'other'].includes(sex) ? sex : null,
    activity: ACTIVITY_FACTORS[activity] ? activity : null,
    hasWorkoutToday: Boolean(hasWorkoutToday),
  };
}

// The fat share of the calorie budget: the midpoint of the physiological
// range, clamped back into it so rounding cannot land outside.
export function defaultFatFraction() {
  return Math.min(
    Math.max((FAT_FRACTION.min + FAT_FRACTION.max) / 2, FAT_FRACTION.min),
    FAT_FRACTION.max,
  );
}

/**
 * Carbs, fat and fibre for a given calorie budget and protein target.
 *
 * Split out of computeTargets so that a caller who already HAS a kcal - the
 * prescription, which takes it from a slider rather than deriving it - gets the
 * identical split rather than a second implementation of it. Two rules for
 * one question is how the targets screen and the plan screen end up showing
 * different carbs for the same calories.
 *
 * Protein is an input and never recomputed here: it comes from body weight and
 * goals, not from the calorie budget, so dragging the kcal slider must not move
 * the number that matters most.
 *
 * Carbs take what is left, and can go to zero. A high-protein, low-carb target
 * is a legitimate outcome for someone who asked for recomposition, and the
 * plan's own worked example lands around 300 g rather than a number derived
 * from a minimum.
 */
export function splitMacrosForKcal({ kcal, proteinG, fatFraction = defaultFatFraction() }) {
  const energy = Number(kcal);
  const protein = Number(proteinG);
  let fatG = Math.round((energy * fatFraction) / 9);
  let carbsG = Math.round((energy - protein * 4 - fatG * 9) / 4);

  if (carbsG < 0) {
    // Protein + fat already exceed the calories. Give the surplus back to
    // carbs rather than printing a negative number or silently dropping
    // protein, which would make the headline protein target a lie.
    carbsG = 0;
    const overshoot = protein * 4 + fatG * 9 - energy;
    fatG = Math.max(0, Math.round((fatG * 9 - overshoot) / 9));
  }

  return {
    fatG,
    carbsG,
    fibreG: Math.round((energy / 1000) * FIBRE_G_PER_1000_KCAL),
  };
}

export function computeTargets(goals, raw, clinical = null) {
  const i = resolveInputs(raw);

  if (!i.ok) {
    // Not an error. The caller stores nothing and the app shows a plan with
    // an empty targets block plus whatever it CAN do, which is the behaviour
    // the intake screen promises when it says "only what's missing is asked".
    return {
      ok: false,
      missing: i.missing,
      targets: null,
      inputs: { missing: i.missing },
    };
  }

  const resting = bmr({
    weightKg: i.weightKg,
    heightCm: i.heightCm,
    age: i.age,
    sex: i.sex,
  });
  const factor = ACTIVITY_FACTORS[i.activity];
  const maintenance = resting * factor;
  const goalList = normaliseGoals(goals);

  // No usable goal is a missing input, not a request for maintenance calories.
  // The single-goal version of this bug was silent: an unrecognised goal fell
  // through `|| [0, 0]` and produced a perfectly plausible maintenance target
  // with nothing in `inputs` to say no goal had been chosen. Someone who picked
  // "lose fat, feel stronger" and got told to eat exactly what they burn today
  // would have no way to notice.
  if (goalList.length === 0) {
    return {
      ok: false,
      missing: ['goals', ...i.missing],
      targets: null,
      inputs: { missing: ['goals', ...i.missing], goals: [] },
    };
  }

  const adjustment = goalAdjustmentKcal(goalList, i.weightKg);
  // Provisional condition rule: a person on medicines for a stated condition
  // gets a smaller deficit. Only ever shrinks a deficit; see clinicalAdjustments.js.
  const clinicalCap = deficitCapKcal(clinical);
  const appliedClinical = [];
  if (clinicalCap !== null && adjustment.value < -clinicalCap) {
    adjustment.value = -clinicalCap;
    appliedClinical.push('deficit_capped');
  }

  let kcal = Math.round(maintenance + adjustment.value);

  // --- The eating-disorder guard, applied before anything else sees kcal ---
  //
  // Three floors, in order of specificity, all of them non-negotiable:
  //   1. never below BMR
  //   2. never below the absolute floor for the user's sex
  //   3. never below the same floor for a 45 kg person of that sex, so a very
  //      light user is not handed a 900 kcal target by arithmetic that is
  //      technically correct and practically dangerous
  const floorBySex =
    i.sex === 'male'
      ? SAFETY.kcalFloorMale
      : i.sex === 'female'
        ? SAFETY.kcalFloorFemale
        : SAFETY.kcalFloorOther;
  const effectiveFloor = Math.max(Math.round(resting), floorBySex);
  let floored = false;
  if (kcal < effectiveFloor) {
    kcal = effectiveFloor;
    floored = true;
  }

  // Protein next, because it is the number that matters most and it should
  // not be scaled off a kcal figure we just clamped. One goal decides it —
  // see proteinSourceFor for why that is a single goal and not a combination.
  const proteinSource = proteinSourceFor(goalList);
  const [pMin, pMax] =
    PROTEIN_PER_KG[proteinSource] || PROTEIN_PER_KG.general_health;
  const proteinPerKg = (pMin + pMax) / 2;
  const proteinG = Math.round(proteinPerKg * i.weightKg);

  // Fat as a fraction, clamped so a large protein target cannot push fat
  // below the level hormones need.
  const fatFraction = defaultFatFraction();
  const split = splitMacrosForKcal({
    kcal,
    proteinG,
    fatFraction,
  });
  const shaped = shapeMacros({ kcal, proteinG, ...split }, clinical);
  const { fatG, carbsG, fibreG } = shaped.macros;
  appliedClinical.push(...shaped.applied);
  const sugarG = sugarLimitG(kcal, clinical);
  if (sugarG !== null) appliedClinical.push('sugar_limit');

  const waterAddend = i.hasWorkoutToday ? WATER_ML_WORKOUT_ADDEND : 0;
  const waterMl = i.weightKg * WATER_ML_PER_KG + waterAddend;

  return {
    ok: true,
    missing: [],
    targets: {
      kcal,
      proteinG,
      carbsG,
      fatG,
      fibreG,
      sugarG,
      waterMl: Math.round(waterMl),
      micros: microAllowances(i.sex, i.age),
    },
    // Stored on the row so "Why these numbers?" never has to re-derive
    // anything. Everything the client needs to write one sentence of
    // explanation is in here.
    inputs: {
      weightKg: round2(i.weightKg),
      heightCm: i.heightCm,
      age: i.age,
      sex: i.sex,
      activity: i.activity,
      activityFactor: factor,
      bmrKcal: Math.round(resting),
      maintenanceKcal: Math.round(maintenance),
      // The goal set that produced this row, in the user's own order. Frozen
      // here as well as on the row because `inputs` is what "Why these numbers?"
      // reads, and an explanation that has to go back to the live goal row is an
      // explanation that changes when they change their mind.
      goals: goalList,
      // Per-goal contributions, so a target built from three goals can say which
      // three and what each one did rather than reporting one anonymous total.
      goalAdjustments: adjustment.perGoal,
      goalAdjustmentKcal: adjustment.value,
      goalAdjustmentRequestedKcal: adjustment.requested,
      // Present only when one of the loss bounds bound. Absent means the
      // requested adjustment was used as-is, which is the normal case.
      // `clampedBy` names the bound that actually applied, because "we asked
      // for 400 and gave you 400-something" is not the same message as "we gave
      // you 300 because 0.75 kg/week is your absolute ceiling" and a user
      // reading one when the other applied has been told something false.
      ...(adjustment.value !== adjustment.requested
        ? {
            clampedFromKcal: adjustment.requested,
            clampedBy: adjustment.clampedBy,
          }
        : {}),
      ...(floored
        ? {
            kcalFloorApplied: effectiveFloor,
            kcalFloorReason: Math.round(resting) > floorBySex ? 'bmr' : 'absolute_floor',
          }
        : {}),
      proteinPerKg: round2(proteinPerKg),
      proteinPerKgRange: [pMin, pMax],
      // Which goal set that range. A user who ticked two goals and is being held
      // to the higher protein figure is entitled to know it came from one of them
      // and which — "1.8 g/kg because you are building muscle" is answerable,
      // "1.8 g/kg" is just an assertion.
      proteinSourceGoal: proteinSource,
      fatFraction: round2(fatFraction),
      waterBaseMl: Math.round(i.weightKg * WATER_ML_PER_KG),
      waterAddend,
      hasWorkoutToday: i.hasWorkoutToday,
      // Present only when a stated condition shaped these numbers. Records
      // the facts used and what changed; never a medicine name.
      ...(clinical?.conditionType
        ? {
            clinical: {
              rulesVersion: CLINICAL_RULES_VERSION,
              conditionType: clinical.conditionType,
              onMedication: Boolean(clinical.onMedication),
              applied: appliedClinical,
            },
          }
        : {}),
    },
  };
}

// Derives which activity band real logged data supports, for the switch from
// guessed to measured at 14 days.
//
// Kept as a separate exported function rather than folded into computeTargets
// because it needs a history query and therefore belongs to the service, not
// the pure engine. The pure engine takes a band; deciding which band is the
// service's job.
export function bandForMeasuredBurn(avgActiveKcal, avgSessionsPerWeek) {
  if (!Number.isFinite(avgActiveKcal) || avgActiveKcal < 0) return null;
  const sessions = Number.isFinite(avgSessionsPerWeek) ? avgSessionsPerWeek : 0;

  // Bands keyed on daily active burn, which is what the factor actually
  // multiplies.
  //
  // Session count is a TIEBREAKER and only inside the moderate band, so
  // someone who trains five times a week but burns 500 active calories is read
  // as "very active" while someone who logs six very short sessions is not.
  //
  // It used to be an unconditional `|| sessions >= 6`, which meant frequency
  // could override any amount of burn — 10 kcal/day of active burn across six
  // sessions a week classified as "very active", raising the multiplier on a
  // target that was then wildly too high. The count is now consulted only
  // where the burn is already in the neighbouring band.
  if (avgActiveKcal >= 750) return 'very_active';
  if (avgActiveKcal >= 400) return sessions >= 5 ? 'very_active' : 'moderate';
  if (avgActiveKcal >= 180) return 'light';
  return 'sedentary';
}

// Rounding lives in constants.js so the target maths, the nutrition totals and
// the stored snapshots all round identically. See roundTo there for why the
// epsilon nudge matters.
function round2(n) {
  return roundTo(n, 2);
}
