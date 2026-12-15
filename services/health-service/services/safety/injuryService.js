// Storage and routines for the injury intake. See injuryRestrictions.js for the
// rules; this file only reads and writes rows and assembles responses.
import prisma from '../../db/prisma.js';
import { createTemplateService } from '../templateService.js';
import { loadExercisePool } from './exerciseSafetyView.js';
import {
  validateRestriction, needsDoctor, constraintsForAll, interpretText,
  INJURY_RULES_REVIEW_STATUS, LEVELS, SIDES, CONDITIONS, MOVEMENT_CHOICES, RED_FLAGS, BODY_PARTS,
} from './injuryRestrictions.js';
import { buildRecoveryRoutine } from './recoveryRoutine.js';

export const MAX_ACTIVE = 10;
const MAX_TEXT = 1000;

const shape = (row, now = new Date()) => ({
  id: row.id, bodyPart: row.bodyPart, side: row.side, condition: row.condition, level: row.level,
  movements: row.movements, redFlags: row.redFlags, seenDoctor: row.seenDoctor,
  expectedEndOn: row.expectedEndOn, note: row.note, status: row.status,
  resolvedAt: row.resolvedAt, createdAt: row.createdAt,
  needsDoctor: row.status === 'active' && needsDoctor(row),
  // Past its end date and still active: the app asks "is it healed?" instead of
  // quietly restoring normal routines.
  dueForReview: row.status === 'active' && !!row.expectedEndOn && row.expectedEndOn.getTime() <= now.getTime(),
});

/** The vocabulary the app renders its choices from. */
export const injuryOptions = () => ({
  bodyParts: Object.entries(BODY_PARTS).map(([key, part]) => ({ key, midline: !!part.midline, limb: part.limb })),
  sides: SIDES, conditions: CONDITIONS, levels: LEVELS, movements: MOVEMENT_CHOICES, redFlags: RED_FLAGS,
  rulesReviewStatus: INJURY_RULES_REVIEW_STATUS,
});

export async function listInjuries(userId, { includeResolved = false } = {}) {
  const rows = await prisma.injuryRestriction.findMany({
    where: { userId, ...(includeResolved ? {} : { status: 'active' }) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map((row) => shape(row));
}

export async function createInjury(userId, body) {
  const data = validateRestriction(body);
  const active = await prisma.injuryRestriction.count({ where: { userId, status: 'active' } });
  if (active >= MAX_ACTIVE) {
    const err = new Error(`At most ${MAX_ACTIVE} active injuries. Mark one as healed first.`);
    err.status = 400;
    throw err;
  }
  const row = await prisma.injuryRestriction.create({ data: { userId, ...data } });
  return shape(row);
}

async function owned(userId, id) {
  const row = await prisma.injuryRestriction.findFirst({ where: { id: Number(id), userId } });
  if (!row) { const err = new Error('Injury not found'); err.status = 404; throw err; }
  return row;
}

export async function updateInjury(userId, id, body) {
  const existing = await owned(userId, id);
  const data = validateRestriction({ ...existing, ...body });
  const row = await prisma.injuryRestriction.update({ where: { id: existing.id }, data });
  return shape(row);
}

export async function resolveInjury(userId, id) {
  const existing = await owned(userId, id);
  const row = await prisma.injuryRestriction.update({
    where: { id: existing.id }, data: { status: 'resolved', resolvedAt: new Date() },
  });
  return shape(row);
}

export async function deleteInjury(userId, id) {
  const existing = await owned(userId, id);
  await prisma.injuryRestriction.delete({ where: { id: existing.id } });
}

export function interpretInjuryText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    const err = new Error('text is required'); err.status = 400; throw err;
  }
  return interpretText(text.slice(0, MAX_TEXT));
}

/** Constraint tokens from the user's active injuries; [] on a failed read. */
export async function loadInjuryConstraints(userId) {
  try {
    const rows = await prisma.injuryRestriction.findMany({ where: { userId, status: 'active' } });
    return constraintsForAll(rows);
  } catch {
    return [];
  }
}

/** The suggested routine for what the person can do right now. */
export async function suggestRoutine(userId) {
  const rows = await prisma.injuryRestriction.findMany({ where: { userId, status: 'active' } });
  if (!rows.length) return { routine: null, reason: 'no_active_injury', injuries: [] };
  const pool = await loadExercisePool();
  const routine = buildRecoveryRoutine(constraintsForAll(rows), pool, {
    doctorFirst: rows.some((r) => needsDoctor(r)),
    anythingOut: rows.some((r) => r.level === 'out' || r.condition === 'fracture_cast' || r.condition === 'post_surgery'),
  });
  return { routine, reason: null, injuries: rows.map((row) => shape(row)) };
}

/** Copy the suggestion into the person's own routines. */
export async function saveSuggestedRoutine(userId) {
  const { routine } = await suggestRoutine(userId);
  if (!routine || !routine.exercises.length) {
    const err = new Error('There is no routine to save right now.'); err.status = 400; throw err;
  }
  return createTemplateService(userId, {
    name: routine.name,
    exercises: routine.exercises.map((row) => ({
      exerciseId: row.exerciseId, phase: row.phase, targetSets: row.targetSets,
      targetReps: row.targetReps ?? undefined, targetDurationSeconds: row.targetDurationSeconds ?? undefined,
      restSeconds: row.restSeconds,
    })),
  });
}
