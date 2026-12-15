// A workout started from a shipped routine must run the same gentler exercises
// the routine list showed. The user's own routines run as written.
// Run with: node --experimental-test-module-mocks --test
import { test } from 'node:test';
import assert from 'node:assert/strict';

const squat = { id: 1, name: 'Bodyweight Squat', muscleGroup: 'legs', equipment: 'bodyweight', loggingType: 'sets_reps_weight', primaryMuscles: ['Quadriceps'], createdByUserId: null };
const glute = { id: 2, name: 'Glute Bridge', muscleGroup: 'legs', equipment: 'bodyweight', loggingType: 'sets_reps_weight', primaryMuscles: ['Glutes'], createdByUserId: null };
const row = (exercise) => ({ id: exercise.id * 10, exerciseId: exercise.id, exercise, order: 0, phase: 'main', targetSets: 2, targetReps: 10 });

let templates;
let injuryZones;
let created;
let startSessionService;

test('setup', async (t) => {
  t.mock.module('../services/routineJourneyService.js', { exports: { recordRoutineWorkout: async () => null } });
  t.mock.module('@prisma/client', {
    exports: {
      PrismaClient: class {
        constructor() {
          this.$transaction = async (work) => work(this);
          this.exercise = { findMany: async () => [squat, glute] };
          this.personalisationProfile = { findUnique: async () => ({ injuryZones }) };
          this.workoutTemplate = { findUnique: async ({ where }) => templates.find((tpl) => tpl.id === where.id) ?? null };
          this.sessionExercise = { findMany: async () => [], count: async () => 0 };
          this.workoutSession = {
            findFirst: async () => null,
            count: async () => 1,
            findUnique: async () => null,
            create: async ({ data }) => {
              created = data;
              return {
                id: 1, userId: data.userId, startedAt: new Date(),
                exercises: (data.exercises?.create ?? []).map((e, i) => ({ ...e, id: i + 1, sets: e.sets.create })),
              };
            },
          };
        }
      },
      Prisma: {},
    },
  });
  ({ startSessionService } = await import('../services/workoutSessionService.js'));
});

test('a shipped routine starts with the swapped exercise for a user with a knee flag', async () => {
  templates = [{ id: 5, userId: null, isSystem: true, exercises: [row(squat)] }];
  injuryZones = ['knee'];
  await startSessionService(1, 5);
  assert.deepEqual(created.exercises.create.map((e) => e.exerciseId), [2]);
});

test('a shipped routine is unchanged when the user flagged nothing', async () => {
  templates = [{ id: 5, userId: null, isSystem: true, exercises: [row(squat)] }];
  injuryZones = [];
  await startSessionService(1, 5);
  assert.deepEqual(created.exercises.create.map((e) => e.exerciseId), [1]);
});

test('a routine the user wrote runs exactly as written', async () => {
  templates = [{ id: 6, userId: 1, isSystem: false, exercises: [row(squat)] }];
  injuryZones = ['knee'];
  await startSessionService(1, 6);
  assert.deepEqual(created.exercises.create.map((e) => e.exerciseId), [1]);
});
