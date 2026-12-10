import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shareProfileFactsToGoal, shareLedgerFactsToProfile } from '../services/profileFacts.js';

function fakePrisma({ goal = null, profile = null, personalisation = null } = {}) {
  const state = { goal, profile, personalisation, writes: [] };
  return {
    state,
    healthGoal: {
      findUnique: async () => state.goal,
      update: async ({ data }) => { state.writes.push(['goal', data]); state.goal = { ...state.goal, ...data }; },
    },
    healthProfile: {
      findUnique: async () => state.profile,
      upsert: async ({ create, update }) => { state.writes.push(['profile', state.profile ? update : create]); state.profile = { ...state.profile, ...(state.profile ? update : create) }; },
    },
    personalisationProfile: {
      findUnique: async () => state.personalisation,
      upsert: async ({ create, update }) => { state.writes.push(['personalisation', state.personalisation ? update : create]); state.personalisation = { ...state.personalisation, ...(state.personalisation ? update : create) }; },
    },
  };
}

test('a corrected height reaches the goal the target is computed from', async () => {
  const prisma = fakePrisma({ goal: { heightCm: 170, diet: null, allergies: [] } });
  const r = await shareProfileFactsToGoal({ prisma, userId: 1, heightCm: 175.4 });
  assert.deepEqual(r.changed, ['heightCm']);
  assert.equal(prisma.state.goal.heightCm, 175);
});

test('nothing is written when the goal already agrees', async () => {
  const prisma = fakePrisma({ goal: { heightCm: 175, diet: 'veg', allergies: ['peanut'] } });
  const r = await shareProfileFactsToGoal({
    prisma, userId: 1, heightCm: 175, dietType: 'vegetarian', allergyStatus: 'has', allergies: ['peanut'],
  });
  assert.deepEqual(r.changed, []);
  assert.equal(prisma.state.writes.length, 0);
});

test('no goal means no ledger setup is invented', async () => {
  const prisma = fakePrisma();
  const r = await shareProfileFactsToGoal({ prisma, userId: 1, heightCm: 180, dietType: 'vegan' });
  assert.deepEqual(r.changed, []);
  assert.equal(prisma.state.writes.length, 0);
});

test('diets with no ledger equivalent are left alone', async () => {
  const prisma = fakePrisma({ goal: { heightCm: 170, diet: 'non_veg', allergies: [] } });
  const r = await shareProfileFactsToGoal({ prisma, userId: 1, dietType: 'keto' });
  assert.deepEqual(r.changed, []);
  assert.equal(prisma.state.goal.diet, 'non_veg');
});

test('allergies follow the profile; "none" clears, "prefer_not" leaves them', async () => {
  const prisma = fakePrisma({ goal: { heightCm: 170, diet: null, allergies: ['milk'] } });
  await shareProfileFactsToGoal({ prisma, userId: 1, allergyStatus: 'prefer_not' });
  assert.deepEqual(prisma.state.goal.allergies, ['milk']);
  await shareProfileFactsToGoal({ prisma, userId: 1, allergyStatus: 'has', allergies: ['milk', 'egg'] });
  assert.deepEqual(prisma.state.goal.allergies, ['milk', 'egg']);
  await shareProfileFactsToGoal({ prisma, userId: 1, allergyStatus: 'none' });
  assert.deepEqual(prisma.state.goal.allergies, []);
});

test('ledger height and diet reach the health profile side', async () => {
  const prisma = fakePrisma();
  const r = await shareLedgerFactsToProfile({ prisma, userId: 1, heightCm: 168, diet: 'egg' });
  assert.deepEqual(r.changed.sort(), ['diet', 'height']);
  assert.equal(prisma.state.personalisation.heightCm, 168);
  assert.equal(prisma.state.profile.dietType, 'eggetarian');
  assert.equal(prisma.state.profile.followsDiet, true);
});

test('ledger allergies are never copied into the consent-gated profile', async () => {
  const prisma = fakePrisma();
  await shareLedgerFactsToProfile({ prisma, userId: 1, heightCm: 168, diet: 'veg', allergies: ['peanut'] });
  assert.equal(prisma.state.profile.allergies, undefined);
});

test('an unchanged ledger answer writes nothing', async () => {
  const prisma = fakePrisma({ personalisation: { heightCm: 168 }, profile: { dietType: 'vegetarian', followsDiet: true } });
  const r = await shareLedgerFactsToProfile({ prisma, userId: 1, heightCm: 168, diet: 'veg' });
  assert.deepEqual(r.changed, []);
});
