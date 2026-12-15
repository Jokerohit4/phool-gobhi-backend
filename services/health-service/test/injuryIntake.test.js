// Injury intake: validation, plain-words reading, constraints, limb rules, the
// suggested routine against the real exercise library, and the stored rows.
// Run with: node --experimental-test-module-mocks --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync(new URL('../prisma/exerciseCatalogue.json', import.meta.url), 'utf8'));
const library = (Array.isArray(raw) ? raw : raw.exercises).map((e, i) => ({ id: i + 1, ...e }));
const named = (name) => library.find((e) => e.name === name);

let rows = [];
let nextId = 1;
let templatesCreated = [];
let rules; let limbs; let stress; let service; let builder;

test('setup', async (t) => {
  t.mock.module('@prisma/client', {
    exports: {
      PrismaClient: class {
        constructor() {
          this.exercise = { findMany: async () => library };
          this.personalisationProfile = { findUnique: async () => ({ injuryZones: ['wrist'] }) };
          this.injuryRestriction = {
            count: async ({ where }) => rows.filter((r) => r.userId === where.userId && r.status === where.status).length,
            findMany: async ({ where }) => rows.filter((r) => r.userId === where.userId && (!where.status || r.status === where.status)),
            findFirst: async ({ where }) => rows.find((r) => r.id === where.id && r.userId === where.userId) ?? null,
            create: async ({ data }) => { const r = { id: nextId++, status: 'active', resolvedAt: null, createdAt: new Date(), ...data }; rows.push(r); return r; },
            update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
            delete: async ({ where }) => { rows = rows.filter((r) => r.id !== where.id); },
          };
        }
      },
    },
  });
  t.mock.module('../services/templateService.js', {
    exports: { createTemplateService: async (userId, body) => { templatesCreated.push({ userId, body }); return { id: 99, ...body }; } },
  });
  rules = await import('../services/safety/injuryRestrictions.js');
  limbs = await import('../services/safety/limbModel.js');
  stress = await import('../services/safety/exerciseStress.js');
  builder = await import('../services/safety/recoveryRoutine.js');
  service = await import('../services/safety/injuryService.js');
});

test('validation: midline parts ignore side, limbs need one, bad values are 400', () => {
  const neck = rules.validateRestriction({ bodyPart: 'neck', side: 'left' });
  assert.equal(neck.side, 'na');
  assert.equal(neck.level, 'easy');
  assert.throws(() => rules.validateRestriction({ bodyPart: 'elbow' }), /side/);
  assert.throws(() => rules.validateRestriction({ bodyPart: 'elbow', side: 'left', level: 'nope' }), /level/);
  assert.throws(() => rules.validateRestriction({ bodyPart: 'elbow', side: 'left', movements: ['fly'] }), /movements/);
  assert.throws(() => rules.validateRestriction({ bodyPart: 'tail', side: 'left' }), /bodyPart/);
  const cast = rules.validateRestriction({ bodyPart: 'elbow', side: 'left', condition: 'fracture_cast', seenDoctor: true });
  assert.equal(cast.level, 'out', 'a cast defaults to out of action');
  assert.equal(rules.validateRestriction({ bodyPart: 'knee', side: 'right', note: 'x'.repeat(900) }).note.length, 500);
});

test('reading plain words: the friend with a fractured left elbow', () => {
  const r = rules.interpretText('my friend has his left elbow fractured and is not able to move it');
  assert.equal(r.understood, true);
  assert.deepEqual(r.proposals.map((p) => [p.bodyPart, p.side, p.condition, p.level]), [['elbow', 'left', 'fracture_cast', 'out']]);
});

test('reading plain words: two injuries, movements, and nothing recognised', () => {
  const r = rules.interpretText('right knee pain when I squat, and my lower back hurts when I bend');
  assert.deepEqual(r.proposals.map((p) => [p.bodyPart, p.side]), [['knee', 'right'], ['lower_back', 'na']]);
  assert.ok(r.proposals[0].movements.includes('squat_lunge'));
  assert.ok(r.proposals[1].movements.includes('bend_twist'));
  assert.equal(rules.interpretText('I feel tired').understood, false);
});

test('reading plain words flags warning signs for the person to confirm', () => {
  const r = rules.interpretText('left wrist hurts and my fingers are numb and tingling');
  assert.ok(r.redFlags.includes('numbness_tingling'));
  assert.equal(rules.interpretText('knee pain').redFlags.length, 0);
});

test('constraints: easy is zones only, out adds the limb and impact', () => {
  const easy = rules.constraintsFor({ bodyPart: 'elbow', side: 'left', level: 'easy', condition: 'pain', movements: ['grip'], redFlags: [], seenDoctor: true });
  assert.deepEqual(easy.sort(), ['elbow', 'grip']);
  const out = rules.constraintsFor({ bodyPart: 'elbow', side: 'left', level: 'out', condition: 'fracture_cast', movements: [], redFlags: [], seenDoctor: true });
  assert.ok(out.includes('out:left_arm') && out.includes('impact') && !out.includes('out:right_arm'));
  const both = rules.constraintsFor({ bodyPart: 'knee', side: 'both', level: 'no_load', condition: 'pain', movements: [], redFlags: [], seenDoctor: true });
  assert.ok(both.includes('noload:left_leg') && both.includes('noload:right_leg'));
  const unseen = rules.constraintsFor({ bodyPart: 'knee', side: 'left', level: 'easy', condition: 'pain', movements: [], redFlags: ['visible_deformity'], seenDoctor: false });
  assert.ok(unseen.includes('noload:left_leg'), 'a warning sign tightens an easy restriction');
});

test('limb rules: a cast arm excludes two-handed and hands-on-floor work, keeps one-sided work', () => {
  const zones = ['out:left_arm'];
  for (const name of ['Barbell Bench Press', 'Push-up', 'Plank', 'Pull-up', 'Dumbbell Bench Press']) {
    const exercise = named(name);
    if (exercise) assert.ok(stress.conflictsWith(exercise, zones).length, `${name} needs both arms`);
  }
  for (const name of ['Bodyweight Squat', 'Glute Bridge', 'Dead Bug', 'Treadmill Walk']) {
    const exercise = named(name);
    if (exercise) assert.deepEqual(stress.conflictsWith(exercise, zones), [], `${name} does not need the arm`);
  }
  assert.deepEqual(stress.conflictsWith(named('Single-Arm Lat Pulldown'), zones), [], 'works on the good side');
  assert.ok(stress.conflictsWith(named('Single-Arm Lat Pulldown'), ['out:left_arm', 'out:right_arm']).length, 'both arms out');
});

test('limb rules: a cast leg allows only seated or lying work that does not use the legs', () => {
  const zones = ['out:left_leg'];
  assert.ok(stress.conflictsWith(named('Bodyweight Squat'), zones).length);
  assert.ok(stress.conflictsWith(named('Treadmill Walk'), zones).length);
  assert.ok(stress.conflictsWith(named('Barbell Bench Press'), zones).length, 'free barbell excluded');
  assert.deepEqual(stress.conflictsWith(named('Machine Chest Press'), zones), []);
  assert.deepEqual(stress.conflictsWith(named('Crunch'), zones), []);
});

test('the new zones and movements are real tags', () => {
  assert.ok(stress.stressTagsFor(named('Bodyweight Squat')).has('squat_lunge'));
  assert.ok(stress.stressTagsFor(named('Push-up')).has('hand_support'));
  assert.ok(stress.BODY_ZONES.includes('hip') && stress.BODY_ZONES.includes('ankle'));
  assert.equal(limbs.LIMB_RULES_REVIEW_STATUS, 'pending_clinician_review');
});

test('the suggested routine never conflicts with any restriction, whatever the injury', () => {
  const cases = [
    ['left arm cast', ['elbow', 'out:left_arm', 'impact']],
    ['both arms', ['out:left_arm', 'out:right_arm', 'impact']],
    ['left leg cast', ['knee', 'out:left_leg', 'impact']],
    ['no load right leg', ['noload:right_leg', 'knee']],
    ['lower back', ['lower_back', 'bend_twist', 'impact', 'overhead']],
    ['neck', ['neck', 'overhead', 'impact']],
  ];
  for (const [label, constraints] of cases) {
    const routine = builder.buildRecoveryRoutine(constraints, library, { anythingOut: constraints.some((c) => c.startsWith('out:')) });
    assert.ok(routine.exercises.length >= 3, `${label}: enough to do (${routine.exercises.length})`);
    for (const row of routine.exercises) {
      assert.deepEqual(stress.conflictsWith(row.exercise, constraints), [], `${label}: ${row.exercise.name}`);
      assert.ok(!stress.stressTagsFor(row.exercise).has('impact'), `${label}: ${row.exercise.name} is not impact`);
    }
    assert.ok(routine.exercises.filter((r) => r.phase === 'main').length <= 8);
    assert.ok(routine.notes.includes('doctor_instructions_win'));
  }
});

test('a warning sign means walking only, with see-a-doctor first', () => {
  const routine = builder.buildRecoveryRoutine(['noload:left_arm'], library, { doctorFirst: true });
  assert.ok(routine.exercises.length <= 1);
  assert.ok(routine.notes.includes('see_doctor_first'));
});

test('storing: create, cap, due for review, resolve, delete, and scoping by user', async () => {
  rows = []; nextId = 1;
  const made = await service.createInjury(7, { bodyPart: 'elbow', side: 'left', condition: 'fracture_cast', seenDoctor: true, expectedEndOn: '2020-01-01' });
  assert.equal(made.level, 'out');
  assert.equal(made.dueForReview, true, 'past its end date, still active, asks instead of restoring');
  assert.equal(made.needsDoctor, false);
  const unseen = await service.createInjury(7, { bodyPart: 'knee', side: 'right', condition: 'fracture_cast', seenDoctor: false });
  assert.equal(unseen.needsDoctor, true);
  assert.equal((await service.listInjuries(7)).length, 2);
  assert.equal((await service.listInjuries(8)).length, 0);
  await assert.rejects(service.updateInjury(8, made.id, { level: 'easy' }), /not found/);
  await service.resolveInjury(7, made.id);
  assert.equal((await service.listInjuries(7)).length, 1);
  assert.equal((await service.listInjuries(7, { includeResolved: true })).length, 2);
  await service.deleteInjury(7, unseen.id);
  assert.equal((await service.listInjuries(7, { includeResolved: true })).length, 1);
  rows = [];
  for (let i = 0; i < service.MAX_ACTIVE; i += 1) await service.createInjury(9, { bodyPart: 'neck' });
  await assert.rejects(service.createInjury(9, { bodyPart: 'neck' }), /At most/);
});

test('the routine endpoint: nothing without an injury, doctor-first with a warning sign, saved as the person\'s own', async () => {
  rows = []; nextId = 1; templatesCreated = [];
  assert.equal((await service.suggestRoutine(5)).routine, null);
  await service.createInjury(5, { bodyPart: 'elbow', side: 'left', condition: 'fracture_cast', seenDoctor: true });
  const suggestion = await service.suggestRoutine(5);
  assert.ok(suggestion.routine.exercises.length >= 4);
  assert.equal(suggestion.routine.doctorFirst, false);
  const saved = await service.saveSuggestedRoutine(5);
  assert.equal(saved.name, 'Recovery routine');
  assert.equal(templatesCreated[0].userId, 5);
  assert.ok(templatesCreated[0].body.exercises.every((e) => e.targetSets > 0 && (e.targetReps || e.targetDurationSeconds)));
  await service.createInjury(5, { bodyPart: 'wrist_hand', side: 'right', condition: 'numbness', redFlags: ['numbness_tingling'] });
  assert.equal((await service.suggestRoutine(5)).routine.doctorFirst, true);
});

test('active injuries feed the swap rules next to the onboarding zones', async () => {
  rows = []; nextId = 1;
  await service.createInjury(3, { bodyPart: 'elbow', side: 'left', condition: 'fracture_cast', seenDoctor: true });
  const { loadUserZones } = await import('../services/safety/exerciseSafetyView.js');
  const zones = await loadUserZones(3);
  assert.ok(zones.includes('wrist'), 'the onboarding zone is kept');
  assert.ok(zones.includes('out:left_arm') && zones.includes('elbow'));
});
