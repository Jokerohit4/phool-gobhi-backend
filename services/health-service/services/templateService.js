import { structuredExercises, routineDescription } from './routineStructure.js';
import prisma from '../db/prisma.js';
import { equipmentFit, rankByFit } from './homeSetup.js';
import { progressionFields } from './progressionService.js';
import { createTtlCache } from '../utils/ttlCache.js';
import { assertWorkoutExercisesVisible } from './workoutExerciseAccess.js';
import { rebuildPlan } from './plan/rebuildPlan.js';
import { getOnLayerKeys } from './plan/layerState.js';
import { emitJourneyInvalidate } from '../utils/journeyCacheBus.js';
import { loadExercisePool, normaliseZones, personaliseTemplate } from './safety/exerciseSafetyView.js';

const includeExercises = {
  exercises: { include: { exercise: true }, orderBy: { order: 'asc' } },
};

// "Last done" (shown on the Routines/Workouts home screen) is the most
// recent session actually started from this template — computed here
// rather than denormalized onto WorkoutTemplate, since it's cheap (one
// indexed query) and can never go stale.
//
// Always scoped by userId (added 2026-09-11, alongside system templates
// below): before a template could be shared, every session against a
// template belonged to that template's own owner, so the missing userId
// filter here was latent, not wrong. Once isSystem templates are visible to
// every user, the same query without this filter would leak one user's
// "last done" timestamp onto every OTHER user viewing the same shared
// routine — this fixes that before it could ever happen.
// One grouped query for every template (it used to be one findFirst per
// template: 15-30 round trips for a user with the system routines). Served by
// the (userId, templateId, startedAt) index.
async function attachLastDone(templates, userId) {
  if (templates.length === 0) return [];
  const ids = [...new Set(templates.map((t) => t.id))];
  const groups = await prisma.workoutSession.groupBy({
    by: ['templateId'],
    where: { userId, templateId: { in: ids } },
    _max: { startedAt: true },
  });
  const lastByTemplate = new Map(groups.map((g) => [g.templateId, g._max.startedAt]));
  return templates.map((t) => ({ ...t, lastDoneAt: lastByTemplate.get(t.id) || null }));
}

// System templates are identical for every user and change only through the
// seed (prisma/seedRoutineCatalogue.js) or the admin routine editor, so they
// are cached in-process per instance. Admin writes on this instance evict the
// entry (see routines/catalogueAdminService.js); other instances catch up when
// the TTL lapses.
//
// This plain list keeps the shape older app builds expect: they show every
// template here under "My Routines" and resolve a plan day against it. So it
// carries only the routines flagged `legacyListed` (the original 16 plus the
// ones the coached-plan engine can place in a week). The rest of the catalogue
// is served by GET /templates/catalogue.
export const SYSTEM_TEMPLATES_TTL_MS = 60_000;
export const systemTemplatesCache = createTtlCache({ ttlMs: SYSTEM_TEMPLATES_TTL_MS, maxEntries: 1 });
const loadSystemTemplates = () => systemTemplatesCache.get('system', () => prisma.workoutTemplate.findMany({
  where: { isSystem: true, isPublished: true, OR: [{ legacyListed: true }, { key: null }] },
  include: includeExercises,
  orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
}));

// Returns the caller's own templates AND every system template (H-21) —
// the 12 seeded no-equipment routines are visible to everyone this way,
// with no per-user copy. System templates sort after the user's own (most
// recently updated first, then system templates by name) so a user's
// personal routines stay at the top of their own list.
//
// Home setup (onboarding audit P2): once a user has said what they train with,
// every template carries `equipmentFit` ({ fits, missing }) for the badge, and
// the SYSTEM routines are stably partitioned fits-first. The user's own
// routines keep their order — they built those for themselves, and re-ranking
// someone's own list by our guess would be presumptuous. Before the setup is
// answered, equipmentFit is null and nothing moves.
//
// `scope: 'mine'` returns only the caller's own routines. Newer clients use it
// for "My Routines" and read starters from the catalogue endpoint, so a copy
// and its source are never mixed in one list.
export async function listTemplatesService(userId, { scope } = {}) {
  const [own, system, profile] = await Promise.all([
    prisma.workoutTemplate.findMany({
      where: { userId },
      include: includeExercises,
      orderBy: { updatedAt: 'desc' },
    }),
    scope === 'mine' ? [] : loadSystemTemplates(),
    // Best-effort: a failed read costs the fit badge, never the list.
    (async () => prisma.personalisationProfile.findUnique({
      where: { userId }, select: { homeEquipment: true, homeSetupAt: true, injuryZones: true },
    }))().catch(() => null),
  ]);
  const withFit = (t) => ({ ...t, equipmentFit: equipmentFit(t, profile) });
  // Go-easy zones: shipped routines get gentler swaps; the user's own routines
  // are only flagged, never rewritten.
  const zones = normaliseZones(profile?.injuryZones);
  const pool = zones.length ? await loadExercisePool().catch(() => null) : null;
  const gentler = (t, swap) => (pool ? personaliseTemplate(t, zones, pool, { swap }) : t);
  return attachLastDone(
    [
      ...own.map((t) => gentler(withFit(t), false)),
      ...rankByFit(system, profile).map((t) => gentler(withFit(t), true)),
    ],
    userId,
  );
}

export async function createTemplateService(userId, body) {
  const { name } = body || {};
  const exercises = structuredExercises(body?.exercises);
  const description = routineDescription(body || {});
  if (!name || !Array.isArray(exercises) || exercises.length === 0) {
    const err = new Error('name and a non-empty exercises array are required');
    err.status = 400;
    throw err;
  }
  // targetReps XOR targetDurationSeconds, not both required — a duration
  // exercise (plank, wall sit) has no meaningful rep count, and a
  // sets_reps_weight exercise has no meaningful duration target. Requiring
  // "at least one" rather than tying this to the exercise's own loggingType
  // keeps the check here simple; a client that sends the wrong one for a
  // given exercise gets a target that's just never read on that screen,
  // not a 400 — same permissiveness the rest of this validation has.
  const progression = exercises.map(progressionFields);
  for (const [i, ex] of exercises.entries()) {
    if (!ex.exerciseId || !ex.targetSets || (!progression[i].targetReps && !ex.targetDurationSeconds)) {
      const err = new Error('each exercise needs exerciseId, targetSets and either targetReps or targetDurationSeconds');
      err.status = 400;
      throw err;
    }
  }
  await assertWorkoutExercisesVisible(prisma, userId, exercises.map((exercise) => exercise.exerciseId));
  return prisma.workoutTemplate.create({
    data: {
      userId,
      name,
      ...description,
      exercises: {
        create: exercises.map((ex, i) => ({
          exerciseId: ex.exerciseId,
          order: i,
          phase: ex.phase,
          instructions: ex.instructions,
          targetSets: ex.targetSets,
          targetReps: progression[i].targetReps,
          targetDurationSeconds: ex.targetDurationSeconds ?? null,
          restSeconds: ex.restSeconds ?? null,
          supersetGroup: ex.supersetGroup ?? null,
          repMin: progression[i].repMin,
          repMax: progression[i].repMax,
          targetWeightKg: progression[i].targetWeightKg,
        })),
      },
    },
    include: includeExercises,
  });
}

async function assertOwnsTemplate(templateId, userId) {
  const template = await prisma.workoutTemplate.findUnique({ where: { id: templateId } });
  if (!template || template.userId !== userId) {
    const err = new Error('Template not found');
    err.status = 404;
    throw err;
  }
  return template;
}

// Replace-all semantics for the exercise list — the Create/Edit Routine
// screen always submits the full, reordered list (drag-to-reorder, add,
// remove all happen client-side first), so deleting and recreating the
// TemplateExercise rows is simpler and less error-prone than diffing.
export async function updateTemplateService(templateId, userId, body) {
  await assertOwnsTemplate(templateId, userId);
  const { name } = body || {};
  const exercises = body?.exercises === undefined ? undefined : structuredExercises(body.exercises);
  const description = routineDescription(body || {});
  return prisma.$transaction(async (tx) => {
    if (Array.isArray(exercises)) {
      await assertWorkoutExercisesVisible(tx, userId, exercises.map((exercise) => exercise.exerciseId));
      const progression = exercises.map(progressionFields);
      await tx.templateExercise.deleteMany({ where: { templateId } });
      await tx.templateExercise.createMany({
        data: exercises.map((ex, i) => ({
          templateId,
          exerciseId: ex.exerciseId,
          order: i,
          phase: ex.phase,
          instructions: ex.instructions,
          targetSets: ex.targetSets,
          targetReps: progression[i].targetReps,
          targetDurationSeconds: ex.targetDurationSeconds ?? null,
          restSeconds: ex.restSeconds ?? null,
          supersetGroup: ex.supersetGroup ?? null,
          repMin: progression[i].repMin,
          repMax: progression[i].repMax,
          targetWeightKg: progression[i].targetWeightKg,
        })),
      });
    }
    return tx.workoutTemplate.update({
      where: { id: templateId },
      data: { ...(name ? { name } : {}), ...description },
      include: includeExercises,
    });
  });
}

export async function deleteTemplateService(templateId, userId) {
  await assertOwnsTemplate(templateId, userId);
  // Resolve Journey before opening the transaction: computing it can run its
  // own plan rebuild when a layer unlocks.
  const onLayerKeys = await getOnLayerKeys(prisma, userId);
  // Past sessions keep their own SessionExercise/WorkoutSet rows regardless
  // (they don't cascade off the template) — only WorkoutSession.templateId
  // is nulled by the FK, per Prisma's default behavior for an unspecified
  // onDelete on that relation, so history is never silently deleted by
  // deleting the routine it was started from.
  const scheduleChanged = await prisma.$transaction(async (tx) => {
    const [prescription, journey] = await Promise.all([
      tx.prescription.findUnique({ where: { userId } }),
      tx.journeyProgress.findUnique({ where: { userId } }),
    ]);
    const slots = prescription?.workoutSlots ?? [];
    const remaining = slots.filter((slot) => slot.templateId !== templateId);
    const snapshot = journey?.workoutSnapshot;
    const snapshotChanged = snapshot?.workoutSlots?.some((slot) => slot.templateId === templateId);
    if (snapshotChanged) {
      await tx.journeyProgress.update({
        where: { userId },
        data: { workoutSnapshot: {
          ...snapshot,
          workoutSlots: snapshot.workoutSlots.filter((slot) => slot.templateId !== templateId),
        } },
      });
    }
    if (remaining.length !== slots.length) {
      await tx.prescription.update({ where: { userId }, data: { workoutSlots: remaining } });
      await tx.weeklyGoal.upsert({
        where: { userId },
        create: { userId, sessionsPerWeek: remaining.length },
        update: { sessionsPerWeek: remaining.length },
      });
    }
    await tx.workoutTemplate.delete({ where: { id: templateId } });
    if (remaining.length !== slots.length) {
      await rebuildPlan(tx, userId, { reason: 'edit', onLayerKeys });
    }
    return snapshotChanged || remaining.length !== slots.length;
  }, { isolationLevel: 'Serializable' });
  if (scheduleChanged) {
    emitJourneyInvalidate(userId);
  }
}
