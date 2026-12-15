// Per-user "gentler" view of a routine: exercises that load a body part or
// movement the user said to go easy on are swapped for the closest exercise
// that does not. Applied to routines the app ships (system templates and the
// starter catalogue). A user's own routines are only flagged, never rewritten.
//
// Nothing here is stored: the catalogue stays identical for everyone and the
// swap is computed per request, so a change to the user's zones or to the
// rules takes effect immediately and there is nothing to migrate.
import prisma from '../../db/prisma.js';
import { createTtlCache } from '../../utils/ttlCache.js';
import {
  STRESS_TAGS, conflictsWith, externalSafeTagsFor,
} from './exerciseStress.js';
import { isLimbToken } from './limbModel.js';
import { loadInjuryConstraints } from './injuryService.js';

export const EXERCISE_POOL_TTL_MS = 10 * 60_000;
const poolCache = createTtlCache({ ttlMs: EXERCISE_POOL_TTL_MS, maxEntries: 1 });

/** Every global (staff-curated) exercise: the pool substitutes come from. */
export const loadExercisePool = () => poolCache.get('pool', () => prisma.exercise.findMany({
  where: { createdByUserId: null },
  orderBy: { id: 'asc' },
}));

/** Only values the rules understand, in the order the user chose them. */
export function normaliseZones(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((zone) => STRESS_TAGS.includes(zone) || isLimbToken(zone)))];
}

// When a muscle group has no exercise that avoids the user's zones (every arm
// exercise loads the elbow), work a neighbouring group instead of leaving the
// painful exercise in place.
const FALLBACK_GROUPS = {
  arms: ['shoulders', 'core'], chest: ['core'], back: ['core', 'legs'], shoulders: ['core', 'legs'], legs: ['core'],
};

const overlap = (a = [], b = []) => {
  const set = new Set(a.map((x) => String(x).toLowerCase()));
  return b.filter((x) => set.has(String(x).toLowerCase())).length;
};

/**
 * The closest exercise that avoids every zone, or null. Same muscle group and
 * same logging type (reps vs seconds), so the routine's targets still make
 * sense, and only equipment the routine already uses (or none) so a home
 * routine never turns into a cable-machine one.
 */
export function findSubstitute(original, zones, pool, { usedIds = new Set(), allowedEquipment } = {}) {
  const equipment = allowedEquipment ?? new Set([original.equipment, 'bodyweight']);
  for (const group of [original.muscleGroup, ...(FALLBACK_GROUPS[original.muscleGroup] || [])]) {
    const found = bestInGroup(original, group, zones, pool, usedIds, equipment);
    if (found) return found;
  }
  return null;
}

function bestInGroup(original, group, zones, pool, usedIds, equipment) {
  let best = null;
  for (const candidate of pool) {
    if (candidate.id === original.id || usedIds.has(candidate.id)) continue;
    if (candidate.muscleGroup !== group) continue;
    if (candidate.loggingType !== original.loggingType) continue;
    if (!equipment.has(candidate.equipment)) continue;
    if (conflictsWith(candidate, zones).length) continue;
    const safeTags = externalSafeTagsFor(candidate);
    const score = (candidate.equipment === original.equipment ? 4 : 0)
      + overlap(original.primaryMuscles, candidate.primaryMuscles || []) * 2
      + zones.filter((zone) => safeTags.includes(`${zone}_safe`)).length * 3
      + (candidate.difficulty && candidate.difficulty === original.difficulty ? 1 : 0);
    if (!best || score > best.score || (score === best.score && candidate.id < best.candidate.id)) {
      best = { candidate, score };
    }
  }
  return best?.candidate ?? null;
}

/**
 * The routine as this user should see it.
 *
 * `swap: true` replaces conflicting exercises (the row keeps its sets, reps,
 * rest and phase). When nothing suitable exists the exercise stays and is
 * listed under `unresolved`, so the app can say so rather than hide it.
 * `swap: false` only flags, for routines the user wrote themselves.
 */
export function personaliseTemplate(template, zones, pool, { swap = true } = {}) {
  if (!zones?.length || !template?.exercises?.length) return template;
  const used = new Set(template.exercises.map((row) => row.exerciseId));
  const allowedEquipment = new Set(['bodyweight']);
  for (const row of template.exercises) if (row.exercise?.equipment) allowedEquipment.add(row.exercise.equipment);
  const swapped = [];
  const unresolved = [];
  const exercises = template.exercises.map((row) => {
    if (!row.exercise) return row;
    const conflicts = conflictsWith(row.exercise, zones);
    if (!conflicts.length) return row;
    const replacement = swap
      ? findSubstitute(row.exercise, zones, pool, { usedIds: used, allowedEquipment })
      : null;
    if (replacement) {
      used.add(replacement.id);
      swapped.push({
        fromExerciseId: row.exerciseId, from: row.exercise.name,
        toExerciseId: replacement.id, to: replacement.name, because: conflicts,
      });
      return {
        ...row,
        exerciseId: replacement.id,
        exercise: replacement,
        substitutedFrom: { exerciseId: row.exerciseId, name: row.exercise.name, because: conflicts },
      };
    }
    unresolved.push({ exerciseId: row.exerciseId, name: row.exercise.name, because: conflicts });
    return { ...row, safetyConflicts: conflicts };
  });
  if (!swapped.length && !unresolved.length) return template;
  return { ...template, exercises, safetyAdjustments: { zones, swapped, unresolved } };
}

/** The user's zones, or [] — a failed read must never break a routine list. */
export async function loadUserZones(userId) {
  try {
    const profile = await prisma.personalisationProfile.findUnique({
      where: { userId }, select: { injuryZones: true },
    });
    // The zones chosen at onboarding, plus whatever the person's active
    // injuries add (zones, movements and limb restrictions).
    const fromInjuries = await loadInjuryConstraints(userId);
    return normaliseZones([...(profile?.injuryZones || []), ...fromInjuries]);
  } catch {
    return [];
  }
}
