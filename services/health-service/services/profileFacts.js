// One answer, one meaning: the facts the user gives in more than one place.
//
// Height, diet and allergies are asked by the health-profile questionnaire AND
// by the ledger setup wizard, and each stores its own copy (HealthProfile /
// PersonalisationProfile on one side, HealthGoal on the other). The audit of
// 2026-12 found the copies drifting: a height corrected in the health profile
// never reached the nutrition target, because HealthGoal.heightCm is read
// first and was only written by the wizard; the goal plan read one diet copy
// and the ledger plan the other.
//
// What this module does NOT do is re-derive the historical snapshots. Age and
// sex stay snapshotted on HealthGoal (see the note there). It only carries an
// answer the user EXPLICITLY gave or corrected to the other copies, so the two
// screens can never disagree about something the user told us once.
//
// Allergies are copied from the health profile to the goal only; the reverse is
// deliberately absent. They are a sensitive health-profile field behind their
// own consent, and writing one there from the ledger would bypass it.

export const PROFILE_DIET_TO_GOAL = {
  vegetarian: 'veg',
  eggetarian: 'egg',
  non_vegetarian: 'non_veg',
  vegan: 'vegan',
  jain: 'jain',
};
export const GOAL_DIET_TO_PROFILE = Object.fromEntries(
  Object.entries(PROFILE_DIET_TO_GOAL).map(([profile, goal]) => [goal, profile]),
);

/**
 * Health-profile answers -> the ledger's HealthGoal row.
 *
 * Only touches a goal that already exists: creating one here would invent a
 * ledger setup the user never did. Returns the names of the fields it changed
 * so the caller knows whether the nutrition target needs recomputing.
 */
export async function shareProfileFactsToGoal({ prisma, userId, heightCm, dietType, allergyStatus, allergies }) {
  const goal = await prisma.healthGoal.findUnique({ where: { userId } });
  if (!goal) return { changed: [] };

  const data = {};
  if (heightCm != null && goal.heightCm !== Math.round(heightCm)) data.heightCm = Math.round(heightCm);
  const mappedDiet = PROFILE_DIET_TO_GOAL[dietType];
  if (mappedDiet && goal.diet !== mappedDiet) data.diet = mappedDiet;
  if (allergyStatus === 'has' && Array.isArray(allergies)) {
    const same = allergies.length === (goal.allergies || []).length
      && allergies.every((a) => (goal.allergies || []).includes(a));
    if (!same) data.allergies = allergies;
  } else if (allergyStatus === 'none' && (goal.allergies || []).length) {
    data.allergies = [];
  }

  const changed = Object.keys(data);
  if (changed.length) await prisma.healthGoal.update({ where: { userId }, data });
  return { changed };
}

/**
 * Ledger setup answers -> the health profile side.
 *
 * Height goes to PersonalisationProfile (the column the health profile writes
 * and the goal plan reads). Diet goes to HealthProfile.dietType, which is not a
 * sensitive field. Allergies are NOT copied; see the header.
 */
export async function shareLedgerFactsToProfile({ prisma, userId, heightCm, diet }) {
  const changed = [];
  if (heightCm != null) {
    const rounded = Math.round(heightCm);
    const current = await prisma.personalisationProfile.findUnique({ where: { userId }, select: { heightCm: true } });
    if (!current || current.heightCm !== rounded) {
      await prisma.personalisationProfile.upsert({
        where: { userId },
        create: { userId, heightCm: rounded },
        update: { heightCm: rounded },
      });
      changed.push('height');
    }
  }
  const mapped = GOAL_DIET_TO_PROFILE[diet];
  if (mapped) {
    const current = await prisma.healthProfile.findUnique({ where: { userId }, select: { dietType: true, followsDiet: true } });
    if (!current || current.dietType !== mapped || current.followsDiet !== true) {
      await prisma.healthProfile.upsert({
        where: { userId },
        create: { userId, dietType: mapped, followsDiet: true },
        update: { dietType: mapped, followsDiet: true },
      });
      changed.push('diet');
    }
  }
  return { changed };
}

/**
 * Every allergy the user has told us, from either place, de-duplicated.
 * Read for the user's own food warnings, never to constrain a target.
 */
export async function loadUserAllergies({ prisma, userId }) {
  const [goal, profile] = await Promise.all([
    prisma.healthGoal.findUnique({ where: { userId }, select: { allergies: true } }),
    prisma.healthProfile.findUnique({ where: { userId }, select: { allergyStatus: true, allergies: true } }),
  ]);
  const fromProfile = profile?.allergyStatus === 'has' ? profile.allergies || [] : [];
  const fromGoal = goal?.allergies || [];
  const seen = new Set();
  return [...fromGoal, ...fromProfile].filter((a) => {
    const key = String(a).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
