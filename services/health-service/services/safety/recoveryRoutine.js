// A suggested routine built around what the person CAN do. Chosen by rules from
// our reviewed exercise library only; nothing is generated, and a doctor's or
// physiotherapist's instructions always override it.
//
// Not a rehabilitation programme: it keeps the rest of the body moving (and,
// for people watching their glucose, keeps walking in) while the injured part
// is protected. It never includes an exercise that conflicts with ANY active
// restriction, and never an impact exercise when something is out of action.
import { conflictsWith, stressTagsFor } from './exerciseStress.js';

export const RECOVERY_ROUTINE_REVIEW_STATUS = 'pending_clinician_review';

const MAIN_COUNT = 6;
const PER_GROUP_MAX = 2;
const GROUP_ORDER = ['legs', 'core', 'back', 'chest', 'shoulders', 'arms', 'fullBody'];
const GENTLE_CARDIO = /walk|march in place|stationary bike|recumbent|cycling|bicycling|treadmill walk|hiking/i;
const NOT_WHEN_OUT = /jump|hop|run|sprint|skater|fast feet|butt kick|aerobic|step jack|knee drive|burpee|plyo|dance|agility|ladder|box|hik/i;
const EQUIPMENT_SCORE = { bodyweight: 3, machine: 2, dumbbell: 1, kettlebell: 0, cable: 0, other: 1, barbell: -2 };

const rowFor = (exercise, order) => {
  const type = exercise.loggingType;
  const base = { exerciseId: exercise.id, exercise, order, phase: 'main', restSeconds: 60 };
  if (type === 'sets_reps_weight') return { ...base, targetSets: 2, targetReps: 10, targetDurationSeconds: null };
  if (type === 'duration') return { ...base, targetSets: 2, targetReps: null, targetDurationSeconds: 30 };
  return { ...base, targetSets: 1, targetReps: null, targetDurationSeconds: 600, restSeconds: 0 };
};

const score = (exercise) => (EQUIPMENT_SCORE[exercise.equipment] ?? 0)
  + (/beginner|easy/i.test(exercise.difficulty || '') ? 2 : 0)
  - (/advanced|expert/i.test(exercise.difficulty || '') ? 3 : 0);

/**
 * @param {string[]} constraints constraint tokens from constraintsForAll
 * @param {object[]} pool        the global exercise library
 * @param {{doctorFirst?: boolean, anythingOut?: boolean}} opts
 */
export function buildRecoveryRoutine(constraints, pool, { doctorFirst = false, anythingOut = false } = {}) {
  const allowed = pool.filter((exercise) => !conflictsWith(exercise, constraints).length
    && !stressTagsFor(exercise).has('impact')
    && !(anythingOut && NOT_WHEN_OUT.test(exercise.name)));
  const byBest = (a, b) => score(b) - score(a) || a.id - b.id;
  const walk = allowed
    .filter((e) => e.muscleGroup === 'cardio' && GENTLE_CARDIO.test(e.name))
    .sort((a, b) => (/walk/i.test(b.name) - /walk/i.test(a.name)) || byBest(a, b))[0] ?? null;

  const picked = [];
  if (!doctorFirst) {
    const counts = {};
    const used = new Set();
    for (let round = 0; round < PER_GROUP_MAX && picked.length < MAIN_COUNT; round += 1) {
      for (const group of GROUP_ORDER) {
        if (picked.length >= MAIN_COUNT) break;
        if ((counts[group] || 0) > round) continue;
        const candidate = allowed
          .filter((e) => e.muscleGroup === group && !used.has(e.id) && !/stretch/i.test(e.name) && e.loggingType !== 'duration_distance')
          .sort(byBest)[0];
        if (!candidate) continue;
        used.add(candidate.id);
        counts[group] = (counts[group] || 0) + 1;
        picked.push(candidate);
      }
    }
  }
  const stretch = allowed
    .filter((e) => /stretch/i.test(e.name) && e.loggingType === 'duration')
    .sort(byBest)[0] ?? null;

  const exercises = [walk, ...picked, ...(doctorFirst ? [] : [stretch])]
    .filter(Boolean)
    .map((exercise, i) => rowFor(exercise, i));
  return {
    name: 'Recovery routine',
    exercises,
    // Keys the app translates; the first one always shows.
    notes: [
      'doctor_instructions_win',
      ...(doctorFirst ? ['see_doctor_first'] : []),
      ...(exercises.length < 3 && !doctorFirst ? ['few_safe_options'] : []),
    ],
    doctorFirst,
  };
}
