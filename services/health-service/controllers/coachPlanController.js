import { recordRequestError } from '../utils/logger.js';
import prisma from '../db/prisma.js';
import * as todayService from '../services/plan/todayService.js';
import { getPlanToday, setPlanToday } from '../utils/planResponseCache.js';
import { rebuildPlan } from '../services/plan/rebuildPlan.js';
import * as prescriptionService from '../services/ledger/prescriptionService.js';
import * as ledgerPlanService from '../services/ledger/ledgerPlanService.js';
import { getMedicalRecordsConsentService } from '../services/ledger/ledgerConsentService.js';
import { getJourney, invalidateJourneyCaches, unlockFoodEarly } from '../services/journey/journeyService.js';
import { track } from '../utils/analytics.js';
import { goalPlanView, normalizeGoalDraft, prepareGoalPlan, recordGoalTask, saveGoalPlan } from '../services/plan/goalPlanService.js';
import { getNutritionConsentService } from '../services/ledger/ledgerConsentService.js';
import { currentNutritionTarget } from '../services/ledger/currentTarget.js';
import { isoDayIST } from '../utils/sessionDay.js';
import { fetchUserProfileInternal } from '../utils/fetchUserProfile.js';
import { hasCoachScopeService } from '../services/coachConsentService.js';
import { hasBiometricConsentService } from '../services/biometricConsentService.js';
import { hasHealthProfileConsentService } from '../services/healthProfileConsentService.js';
import { getDayTotals } from '../services/ledger/nutritionService.js';
import { gatherContext, missingDetails } from '../services/plan/goalPlanContext.js';
import { allSplits, splitSessions } from '../services/plan/goalPlanSplits.js';
import { NEEDS_GENTLE, placeStarters, suggestGoalPlan, trainingAnswers } from '../services/plan/goalPlanPersonalisation.js';
import { blocksCalorieCut, burnKcal, energyModel, holdingKcal, jobFor, underweight, MAX_KCAL } from '../services/plan/goalPlanEnergy.js';
import { generatePlan, isTailoringConfigured } from '../services/plan/goalPlanTailor.js';
import { mealsByCount, micros, safeAllergies, sampleDays, todaySoFar } from '../services/plan/goalPlanInsights.js';
import { normaliseLang } from '../services/diet/dietText.js';
import { goalPlanHealthSelect, goalPlanProfile, readOnboardingInputs } from '../services/plan/goalPlanOnboardingInputs.js';
import { goalActivitySources, readGoalActivity } from '../services/plan/goalPlanActivity.js';
import { estimateNutrition, weightPlan } from '../services/plan/goalPlanWeight.js';
import { getSetupState } from '../services/ledger/ledgerIntakeService.js';
import { activeDoctorPlan } from '../services/ledger/doctorPlan.js';


function handle(fn) {
  return async (req, res) => {
    try {
      return await fn(req, res);
    } catch (err) {
      recordRequestError(err);
      const status = err.status || 500;
      return res.status(status).json({
        error: err.error || err.message || 'Server error',
        code: err.code,
        ...(err.layer ? { layer: err.layer } : {}),
        ...(err.field ? { field: err.field } : {}),
      });
    }
  };
}

// GET /plan/today
export const getToday = handle(async (req, res) => {
  const localDate = req.query.localDate;
  const cacheDate = localDate ?? todayService.todayIST();
  const today = await getPlanToday(req.userId, cacheDate, () =>
    todayService.buildToday(prisma, req.userId, { localDate: cacheDate }),
  );
  res.json(today);
});

// GET /plan
export const getPlan = handle(async (req, res) => {
  const plan = await todayService.buildPlanDefinition(prisma, req.userId);
  res.json(plan);
});

export const getGoalPlan = handle(async (req, res) => {
  const { userId } = req;
  const current = await prisma.goalPlan.findUnique({ where: { userId } });
  const lang = normaliseLang(req.query.lang ?? req.headers?.['accept-language']);
  if (current) {
    let view = await withGoalActivity(userId, goalPlanView(current));
    if (req.query.insights !== '1') return res.json(view);
    const facts = await bodyFacts(userId, view.today);
    let row = current;
    if (facts && current.draft.holdPending) {
      row = await reviewHold(userId, current, facts, lang);
      if (row !== current) view = await withGoalActivity(userId, goalPlanView(row));
    }
    return res.json({ ...view, insights: await planInsights(userId, facts, row.draft, lang) });
  }
  if (req.query.suggest !== '1') return res.json(goalPlanView(null));
  const inputs = readOnboardingInputs(req.query.onboardingInputs);
  // The newer screen builds from everything we hold, and only once it has all it needs.
  const full = req.query.insights === '1';
  if (full) {
    const missing = await detailsStillNeeded(userId, isoDayIST());
    if (missing.length) {
      track('goal_plan_details_missing', userId, { fields: missing, count: missing.length });
      return res.json({ ...goalPlanView(null, isoDayIST()), missing, ...(inputs ? { onboardingInputsApplied: true } : {}) });
    }
  }
  const onboarding = full ? null : inputs;
  const uses = (input) => !onboarding || onboarding.has(input);
  const healthSelect = goalPlanHealthSelect(onboarding);
  const usesPrescription = ['trainingHistory', 'trainingLocation', 'fitnessGoals', 'workoutFrequency'].every(uses);
  const [profile, basic, nutritionConsent, biometric, healthProfileConsent, medicalConsent, health] = await Promise.all([
    fetchUserProfileInternal(userId, { purpose: 'goal_plan' }),
    (usesPrescription || uses('returnBarrier')) && hasCoachScopeService(userId, 'basic'),
    getNutritionConsentService(userId),
    uses('bodyWeight') && hasBiometricConsentService(userId),
    (uses('allergies') || uses('healthConcerns')) && hasHealthProfileConsentService(userId),
    uses('reportGuidance') && getMedicalRecordsConsentService(userId),
    Object.keys(healthSelect).length ? prisma.healthProfile.findUnique({
      where: { userId },
      select: healthSelect,
    }) : null,
  ]);
  const today = isoDayIST();
  const [prescription, nutrition, weight, journey, allergy, concern, guidance] = await Promise.all([
    // Starter prescriptions may encode omitted training answers.
    basic && usesPrescription ? prisma.prescription.findUnique({ where: { userId } }) : null,
    nutritionConsent.granted && !nutritionConsent.needsReconsent
      ? currentNutritionTarget(prisma, userId)
      : null,
    biometric && !health?.weightDeclined ? prisma.biometricEntry.findFirst({
      where: { userId, metric: 'weight', unit: 'kg', source: 'manual', localDate: { lte: today } },
      orderBy: { localDate: 'desc' }, select: { value: true },
    }) : null,
    basic && uses('returnBarrier') ? prisma.journeyProgress.findUnique({ where: { userId }, select: { quitReason: true } }) : null,
    healthProfileConsent && uses('allergies') ? prisma.healthProfile.findUnique({ where: { userId }, select: { allergyStatus: true } }) : null,
    healthProfileConsent && uses('healthConcerns') ? prisma.healthCondition.findMany({ where: { userId, source: 'user_stated' }, select: { label: true } }) : [],
    medicalConsent?.granted && !medicalConsent.needsReconsent
      ? prisma.guidanceProfile.findUnique({ where: { userId }, select: { confirmedAt: true } })
      : null,
  ]);
  const slots = prescription?.workoutSlots ?? [];
  const templateIds = slots.map((slot) => slot.templateId).filter(Number.isInteger);
  const templates = templateIds.length ? await prisma.workoutTemplate.findMany({
    where: { id: { in: templateIds }, OR: [{ userId }, { isSystem: true }] },
    select: { id: true, name: true, estMinutes: true, exercises: {
      take: 12, orderBy: { order: 'asc' }, select: {
        targetSets: true, targetReps: true, targetDurationSeconds: true,
        exercise: { select: { name: true } },
      },
    } },
  }) : [];
  const byId = new Map(templates.map((template) => [template.id, template]));
  const seed = {
    steps: prescription?.stepsPerDay,
    sleepMinutes: prescription?.sleepMinutes,
    waterMl: nutrition?.waterMl,
    nutrition: nutrition ? {
      kcal: Number(nutrition.kcal), protein: Number(nutrition.proteinG), fat: Number(nutrition.fatG),
    } : null,
    workouts: slots.map((slot, index) => {
      const template = byId.get(slot.templateId);
      return {
        id: `seed-${index}`, weekday: slot.weekday, title: (slot.title || template?.name)?.slice(0, 80),
        minutes: Math.min(180, Math.max(5, template?.estMinutes ?? 30)),
        exercises: template?.exercises.map((move) => ({
          name: move.exercise.name.slice(0, 80),
          sets: Math.min(20, Math.max(1, move.targetSets ?? 1)),
          ...(move.targetDurationSeconds
            ? { seconds: Math.min(600, move.targetDurationSeconds) }
            : { reps: Math.min(100, Math.max(1, move.targetReps ?? 10)) }),
        })) ?? [],
      };
    }),
  };
  // A doctor's calorie target rules out any number of ours.
  const doctor = seed.nutrition ? null : await activeDoctorPlan(prisma, userId, today).catch(() => null);
  const doctorSetsFood = doctor?.targets?.kcal != null;
  const bodyInputs = !seed.nutrition && !doctorSetsFood && weight?.value != null && uses('age')
    ? await estimateInputs(userId, today, profile, Number(weight.value)) : null;
  const personalisation = profile || onboarding ? suggestGoalPlan({
    doctorSetsFood,
    estimate: bodyInputs ? (type) => estimateNutrition(type, bodyInputs) : undefined,
    profile: goalPlanProfile(profile, onboarding), health: health ?? {}, quitReason: journey?.quitReason, seed, today,
    body: { weightKg: weight?.value == null ? null : Number(weight.value) },
    sensitive: {
      allergyStatus: allergy?.allergyStatus, hasIssue: Boolean(concern?.length),
      concerns: (concern ?? []).map((condition) => condition.label),
    },
    hasConfirmedReport: Boolean(guidance?.confirmedAt),
    includeWellnessGoals: onboarding?.has('wellnessGoals') === true,
  }) : null;
  // Only the newer plan screen asks for these; older builds change nothing.
  const facts = personalisation && full ? await bodyFacts(userId, today, profile, uses) : null;
  const insights = personalisation
    ? await applyEnergy(userId, facts, personalisation, { lang, savedFood: Boolean(seed.nutrition), doctorSetsFood, profile }) : null;
  res.json({
    ...goalPlanView(null, today), seed, personalisation, ...(insights ? { insights } : {}),
    ...(inputs ? { onboardingInputsApplied: true } : {}),
  });
});

// A task key without the parts that could say something about health.
const goalTaskKind = (key) => key.startsWith('workout-') ? 'workout'
  : key.startsWith('habit-') ? 'habit' : key === 'meals' ? 'food' : key;

async function detailsStillNeeded(userId, today) {
  const profile = await fetchUserProfileInternal(userId, { purpose: 'goal_plan', required: true });
  const [biometric, consent, health, personal, goal, weight, answered] = await Promise.all([
    hasBiometricConsentService(userId),
    hasHealthProfileConsentService(userId),
    prisma.healthProfile.findUnique({ where: { userId } }),
    prisma.personalisationProfile.findUnique({ where: { userId }, select: { heightCm: true } }),
    prisma.healthGoal.findUnique({ where: { userId }, select: { heightCm: true } }),
    prisma.biometricEntry.findFirst({
      where: { userId, metric: 'weight', unit: 'kg', source: 'manual', localDate: { lte: today } }, select: { id: true },
    }),
    // A condition, or their word that there is none.
    prisma.healthCondition.findFirst({
      where: { userId, source: { in: ['user_stated', 'declared_none'] } }, select: { id: true },
    }),
  ]);
  const training = trainingAnswers(profile ?? {});
  const wantsWorkouts = !training.declined && profile?.currentlyWorksOut !== false;
  return missingDetails({
    profile: profile ?? {},
    health: consent ? health : { ...health, allergyStatus: null },
    heightCm: goal?.heightCm ?? personal?.heightCm ?? null,
    weightKg: biometric && weight ? true : null,
    healthAnswered: consent && Boolean(answered),
    wantsWorkouts, place: training.place, days: training.days,
  });
}

// What the energy model and the no-cut rule need. Each sensitive read sits
// behind its consent, and a missing answer only leaves that part out.
async function bodyFacts(userId, today, knownProfile, uses = () => true) {
  try {
    const profile = knownProfile ?? await fetchUserProfileInternal(userId, { purpose: 'goal_plan' });
    const [nutrition, biometric, healthConsent, health] = await Promise.all([
      getNutritionConsentService(userId),
      hasBiometricConsentService(userId),
      hasHealthProfileConsentService(userId),
      prisma.healthProfile.findUnique({ where: { userId }, select: { weightDeclined: true, occupation: true, dietType: true, followsDiet: true } }),
    ]);
    const [weight, conditions] = await Promise.all([
      uses('bodyWeight') && biometric && !health?.weightDeclined ? prisma.biometricEntry.findFirst({
        where: { userId, metric: 'weight', unit: 'kg', source: 'manual', localDate: { lte: today } },
        orderBy: { localDate: 'desc' }, select: { value: true },
      }) : null,
      uses('healthConcerns') && healthConsent ? prisma.healthCondition.findMany({ where: { userId, source: 'user_stated' }, select: { label: true } }) : [],
    ]);
    const inputs = await estimateInputs(userId, today, profile, weight?.value == null ? null : Number(weight.value));
    return {
      today,
      weightKg: inputs?.weightKg, heightCm: Number(inputs?.heightCm), age: Number(inputs?.age), sex: inputs?.sex,
      job: jobFor({ occupation: health?.occupation, dayPattern: profile?.wellnessDayPattern }),
      diet: health?.followsDiet === false ? null : health?.dietType ?? null,
      concerns: (conditions ?? []).map((condition) => condition.label),
      training: trainingAnswers(profile),
      foodConsent: nutrition.granted && !nutrition.needsReconsent,
    };
  } catch (error) {
    recordRequestError(error);
    return null;
  }
}

function mustNotCut(facts, draft, tailored) {
  return draft?.noCut === true || draft?.holdPending === true || facts.age < 18 || underweight(facts) || blocksCalorieCut(facts.concerns) ||
    (facts.concerns.length > 0 && !tailored && !isTailoringConfigured());
}

async function planInsights(userId, facts, draft, lang, extra = {}) {
  if (!facts) return null;
  const model = energyModel({ ...facts, job: draft.job ?? facts.job });
  const noCut = extra.noCut ?? mustNotCut(facts, draft, false);
  const allergies = await safeAllergies(prisma, userId);
  // Without these there is nothing to show, so say which ones are wanted.
  const missing = model ? [] : [['weight', facts.weightKg], ['height', facts.heightCm], ['age', facts.age], ['sex', facts.sex]]
    .filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) console.log('goal plan energy unavailable, missing:', missing.join(','));
  return {
    energy: model,
    // The latest weight they entered themselves, when they share it.
    weightKg: facts.weightKg ?? null,
    missing,
    training: facts.training,
    noCut,
    status: extra.status ?? (draft.holdPending ? 'unavailable' : noCut && facts.concerns.length ? 'no_cut' : null),
    reason: extra.reason ?? null,
    micros: facts.sex ? micros({ sex: facts.sex, age: facts.age, kcal: draft.nutrition?.kcal }) : null,
    meals: allergies && draft.nutrition
      ? sampleDays({ today: facts.today, diet: draft.diet ?? facts.diet, kcal: draft.nutrition.kcal, allergies, lang }) : [],
    today: await todaySoFar(prisma, userId, facts.today, { restKcal: model?.restKcal, includeFood: facts.foodConsent }),
    mealsByCount: allergies && draft.nutrition
      ? mealsByCount({ today: facts.today, diet: draft.diet ?? facts.diet, kcal: draft.nutrition.kcal, allergies, lang }) : {},
    // Older builds read one session per place; newer ones a different one per day.
    starters: placeStarters(),
    splits: isGentle(facts)
      ? Object.fromEntries(Object.keys(allSplits()).map((place) => [place, splitSessions(place, 5, { gentle: true })]))
      : allSplits(),
  };
}

const isGentle = (facts) => facts.concerns.some((label) => NEEDS_GENTLE.test(String(label)));

// Without a model, water follows body weight.
const waterFor = (weightKg) => Math.min(3500, Math.max(1500, Math.round((weightKg * 35) / 100) * 100));

// One request for a plan, with everything the person has agreed to share.
async function askModel(userId, { facts, draft, model, profile, workoutDays, mustHold, lang, onFailure }) {
  const [health, biometric, nutrition] = await Promise.all([
    hasHealthProfileConsentService(userId),
    hasBiometricConsentService(userId),
    getNutritionConsentService(userId),
  ]);
  const plan = await generatePlan({
    context: await gatherContext(prisma, userId, {
      profile: { ...profile, age: facts.age },
      consents: { health, biometric, nutrition: nutrition.granted && !nutrition.needsReconsent },
      food: () => getDayTotals(prisma, userId, facts.today),
    }),
    draft, model, weightKg: facts.weightKg, workoutDays,
    careful: facts.concerns.length > 0 || facts.age >= 65, noCut: mustHold, lang,
  }, { onFailure });
  console.log('goal plan model', plan ? 'used' : 'unavailable');
  return plan;
}

// A saved hold that was only waiting for a model: ask again, and either lift it
// or make it lasting. The person's own numbers are left as they are.
async function reviewHold(userId, current, facts, lang) {
  const model = energyModel({ ...facts, job: current.draft.job ?? facts.job });
  if (!model || !isTailoringConfigured()) return current;
  const profile = await fetchUserProfileInternal(userId, { purpose: 'goal_plan' });
  const mustHold = facts.age < 18 || underweight(facts) || blocksCalorieCut(facts.concerns);
  const plan = mustHold ? null : await askModel(userId, {
    facts, draft: current.draft, model, profile, workoutDays: current.draft.workouts.length, mustHold, lang,
  });
  if (!mustHold && !plan) return current;
  const { holdPending, ...draft } = current.draft;
  if (mustHold || plan.noCut) draft.noCut = true;
  const saved = await prisma.goalPlan.updateMany({ where: { userId, revision: current.revision }, data: { draft } });
  // Changed meanwhile: leave it, and review again on the next open.
  return saved.count ? { ...current, draft } : current;
}

// Shapes a fresh suggestion around everything known about the person. A saved
// or doctor's food target is never touched.
async function applyEnergy(userId, facts, personalisation, { lang, savedFood, doctorSetsFood, profile }) {
  if (!facts) return null;
  const { draft, context } = personalisation;
  draft.job = facts.job;
  const place = { gym: 'gym', home: 'home', sports: 'sports', elsewhere: 'outdoors' }[context.location];
  if (place) draft.place = place;
  const model = energyModel(facts);
  const ours = !savedFood && !doctorSetsFood && draft.nutrition && facts.age >= 18;
  const mustHold = draft.noCut === true || facts.age < 18 || underweight(facts) || blocksCalorieCut(facts.concerns);
  let plan = null;
  const started = Date.now();
  let failure = !model ? 'no_model' : !isTailoringConfigured() ? 'not_configured' : null;
  if (model && isTailoringConfigured()) {
    const workoutDays = facts.training.declined ? 0 : facts.training.days ?? draft.workouts.length;
    plan = await askModel(userId, {
      facts, draft, model, profile, workoutDays, mustHold, lang,
      onFailure: (reason) => { failure = reason; },
    });
  }
  track('goal_plan_generated', userId, {
    outcome: plan ? 'ai' : 'fallback', ms: Date.now() - started, ...(plan ? {} : { reason: failure ?? 'error' }),
  });
  if (plan) Object.assign(draft, plan.activity);
  else if (!savedFood && facts.weightKg) draft.waterMl = waterFor(facts.weightKg);
  const noCut = mustHold || (plan ? plan.noCut : facts.concerns.length > 0);
  // The model accounted for the concern, so nothing is waiting on a review.
  if (plan && !noCut) delete context.nutritionForReview;
  if (ours && model) {
    if (plan) draft.nutrition = plan.nutrition;
    else {
      const hold = holdingKcal(model, draft);
      const cut = draft.type === 'weight' && !noCut ? Math.min(400, model.maxDeficitKcal) : 0;
      const surplus = draft.type === 'appearance' && !noCut ? 200 : 0;
      const kcal = Math.min(MAX_KCAL, Math.max(model.floorKcal, Math.round((hold - cut + surplus) / 10) * 10));
      const protein = Math.min(draft.nutrition.protein, Math.floor(kcal / 8));
      draft.nutrition = { kcal, protein, fat: Math.round((kcal * 0.25) / 9) };
    }
  }
  // No model answered: hold for now, but do not mark the plan as held for good.
  const unanswered = !plan && !mustHold && facts.concerns.length > 0 && isTailoringConfigured();
  // A saved target can sit below what this plan burns.
  if (noCut && model && draft.nutrition && !doctorSetsFood) {
    const doctor = savedFood ? await activeDoctorPlan(prisma, userId, facts.today).catch(() => null) : null;
    if (doctor?.targets?.kcal == null) {
      // Past the most food we can plan, no number would hold their weight.
      if (burnKcal(model, draft) > MAX_KCAL) draft.nutrition = null;
      else if (draft.nutrition.kcal < holdingKcal(model, draft)) {
        draft.nutrition = { ...draft.nutrition, kcal: holdingKcal(model, draft) };
      }
    }
  }
  if (unanswered) draft.holdPending = true;
  else if (noCut) draft.noCut = true;
  const status = plan ? 'tailored' : unanswered ? 'unavailable' : facts.concerns.length ? 'no_cut' : null;
  return planInsights(userId, facts, draft, lang, { noCut, status, reason: plan?.reason ?? null });
}

// The facts a food estimate needs.
async function estimateInputs(userId, today, profile, weightKg) {
  try {
    const { prefill } = await getSetupState({
      prisma, userId, localDate: today, fetchProfile: async () => profile,
    });
    return {
      weightKg, heightCm: prefill.heightCm, age: prefill.age, sex: prefill.sex,
      activity: prefill.activity ?? ACTIVITY_BY_FREQUENCY[profile?.weeklyFrequencyIntent] ?? 'light',
    };
  } catch {
    // The rest of the suggested plan still stands without food targets.
    return null;
  }
}

async function withGoalActivity(userId, response) {
  const { plan, today } = response;
  if (!plan) return response;
  const days = [...plan.history, ...plan.schedule].filter(day => day.date <= today);
  const sources = await goalActivitySources(userId, days);
  const { type, noCut, holdPending } = plan.draft;
  const { completed, progress } = await readGoalActivity(prisma, userId, days, sources, {
    byLogging: type === 'glucose' || noCut === true || holdPending === true,
  });
  const view = goalPlanView({ ...plan, schedule: [...plan.history, ...plan.schedule] }, today, completed);
  return { ...view, plan: { ...view.plan, progress }, sources };
}

// The parts of a plan that change what it burns.
const activityKey = (draft) => JSON.stringify([
  draft?.job ?? null, draft?.walking === false ? 0 : draft?.steps,
  (draft?.workouts ?? []).reduce((sum, workout) => sum + workout.minutes, 0),
]);

async function validateGoalNutrition(userId, draft, current) {
  // On a saved plan the server's hold is the true one. An editor cannot drop
  // it, nor bring back one that a review has since lifted.
  if (current) {
    delete draft.holdPending;
    if (current.draft?.noCut) draft.noCut = true;
    else if (current.draft?.holdPending) draft.holdPending = true;
  }
  if (!draft.nutrition) return;
  const { kcal } = draft.nutrition;
  // Unchanged food is only still safe while the plan burns the same.
  const sameKcal = kcal === current?.draft?.nutrition?.kcal;
  if (sameKcal && activityKey(draft) === activityKey(current.draft)) return;
  // Only a doctor's own number stands without the check below. A saved
  // formula target can itself be a deficit.
  const doctor = await activeDoctorPlan(prisma, userId, isoDayIST()).catch(() => null);
  if (doctor?.targets?.kcal === kcal) return;
  const consent = await getNutritionConsentService(userId);
  const agreed = consent.granted && !consent.needsReconsent;
  const target = agreed ? await currentNutritionTarget(prisma, userId) : null;
  let held = 0;
  const facts = await bodyFacts(userId, isoDayIST());
  if (facts && mustNotCut(facts, draft, false)) {
    const model = energyModel({ ...facts, job: draft.job ?? facts.job });
    // Past the most food we can plan, holding calories would still be a cut.
    if (model && burnKcal(model, draft) > MAX_KCAL) {
      throw Object.assign(new Error('This much activity burns more than we can plan food for. Lower the walking or workout targets'), { status: 400 });
    }
    held = model ? holdingKcal(model, draft) : 0;
    if (model && kcal < held) {
      throw Object.assign(new Error(`We do not cut calories in your case. The lowest here is ${holdingKcal(model, draft)} kcal`), { status: 400 });
    }
  }
  if (sameKcal || !target || kcal === Number(target.kcal)) return;
  const { min, max } = prescriptionService.boundsFor(target).kcal;
  // Holding calories can need more than the saved target's usual range.
  const most = Math.max(max, held);
  if (kcal < min || kcal > most) {
    throw Object.assign(new Error(`Calories must be between ${min} and ${most} for this plan`), { status: 400 });
  }
}

export const previewGoalPlan = handle(async (req, res) => {
  const current = await prisma.goalPlan.findUnique({ where: { userId: req.userId } });
  const draft = normalizeGoalDraft(req.body?.draft);
  await validateGoalNutrition(req.userId, draft, current);
  const today = isoDayIST();
  res.json(goalPlanView({ ...prepareGoalPlan(draft, current, today), revision: current?.revision ?? 0 }, today));
});

// A new week for a new place or number of days. Nothing is saved; without a
// model the app falls back to the built-in split.
export const postGoalPlanWorkouts = handle(async (req, res) => {
  const { userId } = req;
  const { place, days } = req.body ?? {};
  if (!['gym', 'home', 'outdoors', 'sports'].includes(place) || !Number.isInteger(days) || days < 1 || days > 7) {
    return res.status(400).json({ error: 'Choose where you train and how many days' });
  }
  const draft = { ...normalizeGoalDraft(req.body?.draft), place };
  const facts = await bodyFacts(userId, isoDayIST());
  const model = facts && energyModel({ ...facts, job: draft.job ?? facts.job });
  if (!model || !isTailoringConfigured()) return res.json({ workouts: null });
  const profile = await fetchUserProfileInternal(userId, { purpose: 'goal_plan' });
  const started = Date.now();
  const plan = await askModel(userId, {
    facts, draft, model, workoutDays: days, lang: normaliseLang(req.body?.lang),
    mustHold: mustNotCut(facts, draft, true),
    // What they just chose replaces what the profile still says.
    profile: {
      ...profile, trainingLocationPref: place === 'outdoors' ? 'other' : place,
      weeklyFrequencyIntent: days <= 2 ? 'one_two' : days <= 4 ? 'three_four' : 'five_plus',
    },
  });
  track('goal_plan_workouts_written', userId, { outcome: plan ? 'ai' : 'fallback', ms: Date.now() - started, days, place });
  res.json({ workouts: plan?.activity.workouts ?? null });
});

const ACTIVITY_BY_FREQUENCY = { one_two: 'light', three_four: 'moderate', five_plus: 'moderate' };

// What a target weight should change. The app applies the answer to its draft,
// so the person still sees and can edit every number before saving.
export const postGoalPlanWeight = handle(async (req, res) => {
  const { userId } = req;
  const targetWeightKg = req.body?.targetWeight;
  if (!Number.isFinite(targetWeightKg) || targetWeightKg <= 0 || targetWeightKg > 1000) {
    return res.status(400).json({ error: 'Check the weight goal' });
  }
  const today = isoDayIST();
  const [biometric, healthConsent, nutritionConsent] = await Promise.all([
    hasBiometricConsentService(userId),
    hasHealthProfileConsentService(userId),
    getNutritionConsentService(userId),
  ]);
  const [declined, concern, doctor, account] = await Promise.all([
    prisma.healthProfile.findUnique({ where: { userId }, select: { weightDeclined: true } }),
    healthConsent ? prisma.healthCondition.findMany({ where: { userId, source: 'user_stated' }, select: { label: true } }) : [],
    activeDoctorPlan(prisma, userId, today),
    fetchUserProfileInternal(userId),
  ]);
  const { prefill } = await getSetupState({
    prisma, userId, localDate: today, fetchProfile: async () => account,
  });
  const saved = nutritionConsent.granted && !nutritionConsent.needsReconsent
    ? await currentNutritionTarget(prisma, userId) : null;
  const model = energyModel({
    weightKg: Number(prefill.weightKg), heightCm: Number(prefill.heightCm), age: Number(prefill.age), sex: prefill.sex,
    job: req.body?.draft?.job,
  });
  const draft = req.body?.draft ? normalizeGoalDraft(req.body.draft) : null;
  // A concern only stops the pace when nothing has accounted for it.
  const labels = (concern ?? []).map((condition) => condition.label);
  const accounted = Boolean(draft?.nutrition) && !draft.noCut && !draft.holdPending && isTailoringConfigured() && !blocksCalorieCut(labels);
  const answer = !healthConsent ? { status: 'needs_consent' } : weightPlan({
    plannedNutrition: accounted && labels.length ? draft.nutrition : undefined,
    maintenanceKcal: model && draft ? burnKcal(model, draft) : undefined,
    targetWeightKg,
    minKcal: saved ? prescriptionService.boundsFor(saved).kcal.min : 0,
    weightKg: biometric && !declined?.weightDeclined && prefill.weightKg != null ? Number(prefill.weightKg) : null,
    heightCm: prefill.heightCm,
    age: prefill.age,
    sex: prefill.sex,
    activity: prefill.activity ?? ACTIVITY_BY_FREQUENCY[account?.weeklyFrequencyIntent] ?? 'light',
    hasConcern: draft?.noCut === true || draft?.holdPending === true || (labels.length > 0 && !accounted),
    hasDoctorCalories: doctor?.targets?.kcal != null,
    today,
  });
  // Which kind of answer, not why: the reason can describe their health.
  track('goal_plan_weight_checked', userId, { result: answer.status === 'ok' ? 'pace' : 'no_pace' });
  res.json(answer);
});

// The check and the write use one read of the plan. If it changed in between,
// both are done again, so a review that ran meanwhile is not undone.
async function checkAndSave(userId, body) {
  for (let attempt = 0; ; attempt++) {
    const draft = normalizeGoalDraft(body?.draft);
    const current = await prisma.goalPlan.findUnique({ where: { userId } });
    await validateGoalNutrition(userId, draft, current);
    try {
      return { current, saved: await saveGoalPlan(prisma, userId, { draft, revision: body?.revision }, isoDayIST(), current) };
    } catch (error) {
      // A real conflict fails the revision check again on the second go.
      if (error.status !== 409 || attempt) throw error;
    }
  }
}

export const putGoalPlan = handle(async (req, res) => {
  const { current, saved } = await checkAndSave(req.userId, req.body);
  if (saved.plan.revision !== current?.revision) {
    if (!current) {
      track('goal_plan_saved', req.userId, {});
    } else if (saved.plan.startDate === current.startDate) {
      track('goal_plan_edited', req.userId, {});
    } else {
      track('goal_plan_phase_started', req.userId, {});
    }
  }
  res.json(await withGoalActivity(req.userId, saved));
});

export const putGoalPlanTask = handle(async (req, res) => {
  const saved = await recordGoalTask(prisma, req.userId, req.body || {});
  const { key, done } = req.body;
  track('goal_plan_task_recorded', req.userId, { task: goalTaskKind(key), done });
  res.json(await withGoalActivity(req.userId, saved));
});

// POST /plan/items/:id/complete
export const completeItem = handle(async (req, res) => {
  const { id } = req.params;
  const { localDate } = req.body || {};

  // Validate date if provided
  if (localDate && !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    const err = new Error('localDate must be YYYY-MM-DD');
    err.status = 400;
    err.code = 'VALIDATION';
    err.field = 'localDate';
    throw err;
  }
  if (localDate && todayService.isFutureDate(localDate)) {
    const err = new Error('Cannot complete for a future date');
    err.status = 400;
    err.code = 'VALIDATION';
    err.field = 'localDate';
    throw err;
  }

  const item = await prisma.planItem.findFirst({ where: { id: Number(id), userId: req.userId } });
  if (!item) {
    const err = new Error('Plan item not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }
  if (!item.active) {
    const err = new Error('That item is not active');
    err.status = 400;
    err.code = 'VALIDATION';
    throw err;
  }

  // Check layer is on
  const onLayerKeys = await todayService.getOnLayerKeys(prisma, req.userId);
  if (item.layerKey && !onLayerKeys.includes(item.layerKey)) {
    const err = new Error('This plan layer is not active');
    err.status = 409;
    err.code = 'LAYER_NOT_ON';
    err.layer = item.layerKey;
    throw err;
  }

  const completed = await ledgerPlanService.completeItem(prisma, {
    userId: req.userId,
    planItemId: Number(id),
    localDate: localDate || todayService.todayIST(),
    how: 'manual',
  });

  // Emit analytics
  track('plan_item_completed', req.userId, {
    row_kind: item.kind,
    layer: item.layerKey,
  });

  const today = await todayService.buildToday(prisma, req.userId, { localDate });
  setPlanToday(req.userId, localDate ?? todayService.todayIST(), today);
  res.json({ today });
});

// DELETE /plan/items/:id/complete
export const uncompleteItem = handle(async (req, res) => {
  const { id } = req.params;
  const { localDate } = req.query;

  if (localDate && !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    const err = new Error('localDate must be YYYY-MM-DD');
    err.status = 400;
    err.code = 'VALIDATION';
    err.field = 'localDate';
    throw err;
  }

  const item = await prisma.planItem.findFirst({ where: { id: Number(id), userId: req.userId } });
  if (!item) {
    const err = new Error('Plan item not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  try {
    await ledgerPlanService.uncompleteItem(prisma, {
      userId: req.userId,
      planItemId: Number(id),
      localDate: localDate || todayService.todayIST(),
    });
  } catch (err) {
    if (err.status === 409 && err.code === 'AUTO_DONE') {
      throw err;
    }
    throw err;
  }

  const today = await todayService.buildToday(prisma, req.userId, { localDate });
  setPlanToday(req.userId, localDate ?? todayService.todayIST(), today);
  res.json({ today });
});

// POST /plan/items
export const createItem = handle(async (req, res) => {
  const { type, ...data } = req.body || {};

  if (type === 'own') {
    const { title, ownKind, schedule } = data;
    if (!title || !ownKind || !schedule) {
      const err = new Error('title, ownKind, and schedule are required');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }
    if (!['habit', 'workout'].includes(ownKind)) {
      const err = new Error('ownKind must be habit or workout');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }
    if (title.length > 60) {
      const err = new Error('Title must be 60 characters or less');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }

    const activeCount = await prisma.planItem.count({ where: { userId: req.userId, active: true } });
    if (activeCount >= 20) {
      const err = new Error('Your plan already has 20 active items. Remove one to add another.');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }

    const item = await prisma.planItem.create({
      data: {
        userId: req.userId,
        kind: ownKind,
        title: title.trim(),
        schedule: schedule.trim(),
        origin: 'user',
        ownKind,
        active: true,
        autoGenerated: false,
      },
    });

    track('plan_edited', req.userId, { what: 'item_added' });

    const today = await todayService.buildToday(prisma, req.userId, {});
    setPlanToday(req.userId, todayService.todayIST(), today);
    res.status(201).json({ item, today });
  } else if (type === 'doctor') {
    const { kind, title, schedule, prescribedBy, prescribedNote, endsOn } = data;
    if (!kind || !title || !schedule) {
      const err = new Error('kind, title, and schedule are required');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }
    if (!['doctor_medication', 'doctor_test', 'doctor_appointment'].includes(kind)) {
      const err = new Error('kind must be doctor_medication, doctor_test, or doctor_appointment');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }

    // Check medical_records consent
    const consent = await getMedicalRecordsConsentService(req.userId);
    if (!consent.granted || consent.needsReconsent) {
      const err = new Error('Medical records consent required');
      err.status = 403;
      err.code = 'CONSENT_REQUIRED';
      err.scope = 'medical_records';
      throw err;
    }

    const activeCount = await prisma.planItem.count({ where: { userId: req.userId, active: true } });
    if (activeCount >= 20) {
      const err = new Error('Your plan already has 20 active items. Remove one to add another.');
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }

    const item = await prisma.planItem.create({
      data: {
        userId: req.userId,
        kind,
        title: title.trim(),
        schedule: schedule.trim(),
        origin: 'doctor',
        prescribedBy: prescribedBy?.trim() || null,
        prescribedNote: prescribedNote?.trim() || null,
        endsOn: endsOn || null,
        active: true,
        autoGenerated: false,
        layerKey: kind === 'doctor_appointment' ? 'health' : 'medicine',
      },
    });

    track('plan_edited', req.userId, { what: 'item_added' });

    const today = await todayService.buildToday(prisma, req.userId, {});
    setPlanToday(req.userId, todayService.todayIST(), today);
    res.status(201).json({ item, today });
  } else {
    const err = new Error('type must be "own" or "doctor"');
    err.status = 400;
    err.code = 'VALIDATION';
    throw err;
  }
});

// DELETE /plan/items/:id
export const deleteItem = handle(async (req, res) => {
  const { id } = req.params;

  const item = await prisma.planItem.findFirst({ where: { id: Number(id), userId: req.userId } });
  if (!item) {
    const err = new Error('Plan item not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  if (item.origin === 'suggested') {
    const err = new Error('Suggested items cannot be deleted directly. Change them through settings or slots.');
    err.status = 409;
    err.code = 'SUGGESTED_ROW';
    throw err;
  }

  await prisma.planItem.update({ where: { id: item.id }, data: { active: false } });

  track('plan_edited', req.userId, { what: 'item_removed' });

  const today = await todayService.buildToday(prisma, req.userId, {});
  setPlanToday(req.userId, todayService.todayIST(), today);
  res.json({ today });
});

// POST /plan/settings/preview
export const previewSettings = handle(async (req, res) => {
  const draft = req.body || {};
  const journey = await getJourney(req.userId);
  const plan = await prescriptionService.previewPlan({ prisma, userId: req.userId, draft, journey });
  res.json({ plan });
});

// PUT /plan/settings
export const saveSettings = handle(async (req, res) => {
  const draft = req.body || {};
  const journey = await getJourney(req.userId);
  const { plan, today } = await prescriptionService.saveSettings({ prisma, userId: req.userId, draft, journey });
  track('plan_edited', req.userId, { what: 'settings' });
  res.json({ plan, today });
});

// PUT /plan/slots
export const saveSlots = handle(async (req, res) => {
  const { slots } = req.body || {};
  if (!Array.isArray(slots)) {
    const err = new Error('slots must be an array');
    err.status = 400;
    err.code = 'VALIDATION';
    throw err;
  }
  const journey = await getJourney(req.userId);
  await prescriptionService.saveSlots({ prisma, userId: req.userId, slots, journey });
  invalidateJourneyCaches(req.userId);
  const [plan, today] = await Promise.all([
    todayService.buildPlanDefinition(prisma, req.userId),
    todayService.buildToday(prisma, req.userId, {}),
  ]);
  setPlanToday(req.userId, todayService.todayIST(), today);
  track('plan_edited', req.userId, { what: 'slots' });
  res.json({ plan, today });
});

// POST /plan/layers/food/early
export const foodEarly = handle(async (req, res) => {
  await unlockFoodEarly(req.userId);

  const today = await todayService.buildToday(prisma, req.userId, {});
  setPlanToday(req.userId, todayService.todayIST(), today);
  res.json({ today });
});
