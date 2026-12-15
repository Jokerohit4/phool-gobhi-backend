// Which limbs an exercise needs, and the extra body zones / movement tags the
// injury-intake feature adds on top of exerciseStress.js.
//
// A body-zone tag ("elbow") says "this exercise loads that joint". That is
// enough for "go easy on it", but not for "this arm is in a cast": then the
// question is whether the exercise NEEDS the arm at all, and whether the person
// would be on their feet. This file answers those from the exercise's name,
// muscle group and equipment, as plain data a clinician can read.
//
// Conservative by design: anything not recognised counts as using both arms and
// both legs standing, so an unknown exercise is excluded rather than assumed
// safe.
//
// REVIEW STATUS: written by engineering, NOT yet reviewed by the clinician.
// Treat every list below as pending until LIMB_RULES_REVIEW_STATUS changes.
export const LIMB_RULES_REVIEW_STATUS = 'pending_clinician_review';

const words = (list) => new RegExp(`(?:^|[^a-z])(?:${list.join('|')})`, 'i');

// ---- extra zones and movements (merged into exerciseStress.js) -----------
export const EXTRA_ZONES = ['hip', 'ankle'];
export const EXTRA_MOVEMENTS = ['push', 'pull', 'squat_lunge', 'hand_support'];

const EXTRA_RULES = {
  hip: words([
    'lunge', 'squat', 'split', 'leg press', 'hip thrust', 'abduct', 'adduct', 'sumo', 'deadlift', 'clam',
    'hydrant', 'kickback', 'step[- ]?up', 'bridge', 'leg raise', 'hip ', 'straight leg', 'windmill', 'pistol',
    'cossack', 'good[- ]?morning', 'jump', 'sprint', 'run', 'jog',
  ]),
  ankle: words([
    'jump', 'hop', 'bound', 'run', 'jog', 'sprint', 'skater', 'plyo', 'calf raise', 'lunge', 'step', 'walk',
    'heel', 'toe', 'burpee', 'jack', 'skipping', 'balance', 'single[- ]leg', 'pistol', 'high knees',
  ]),
  push: words([
    'push', 'press', 'dip', 'fly', 'flye', 'skull', 'tricep', 'pike', 'handstand', 'plank', 'burpee',
  ]),
  pull: words([
    'pull', 'row', 'curl', 'chin', 'face pull', 'shrug', 'lat ', 'pulldown', 'hang', 'muscle[- ]?up', 'bicep',
  ]),
  squat_lunge: words(['squat', 'lunge', 'step[- ]?up', 'step[- ]?down', 'split', 'pistol', 'cossack', 'wall sit']),
  hand_support: words([
    'push[- ]?up', 'press[- ]?up', 'plank', 'handstand', 'burpee', 'crawl', 'mountain climber', 'bear', 'crab',
    'inchworm', 'walkout', 'dip', 'bird dog', 'all fours', 'cat[- ]?cow', 'downward', 'pike', 'cobra',
    'child', 'quadruped', 'donkey', 'fire hydrant', 'wheel', 'roll[- ]?out', 'ab wheel', 'hang', 'hanging',
    'captain', 'toes to bar', 'chin[- ]?up', 'pull[- ]?up',
  ]),
};

const EXTRA_EXCEPTIONS = {
  push: [words(['leg press', 'hip thrust', 'bench dip(?!s)'])].slice(0, 1),
  pull: [words(['leg curl', 'hamstring curl', 'nordic'])],
  hip: [words(['hip flexor stretch'])],
  squat_lunge: [words(['jump squat'])].slice(0, 0),
};

/** Extra stress tags for one exercise (zones and movements added by this file). */
export function extraStressTags(exercise) {
  const name = String(exercise?.name || '').toLowerCase();
  const tags = new Set();
  for (const [tag, rule] of Object.entries(EXTRA_RULES)) {
    if (!rule.test(name)) continue;
    if ((EXTRA_EXCEPTIONS[tag] || []).some((exception) => exception.test(name))) continue;
    tags.add(tag);
  }
  return tags;
}

// ---- limb tokens ---------------------------------------------------------
// 'out:left_arm'    the limb is out of action (cast, sling, post-surgery)
// 'noload:left_arm' the limb may move but must not carry load
const LIMB_TOKEN = /^(out|noload):(left|right)_(arm|leg)$/;

export const isLimbToken = (token) => LIMB_TOKEN.test(String(token));
export const limbToken = (level, side, limb) => `${level}:${side}_${limb}`;

// ---- limb profile ---------------------------------------------------------
const HANDS_BEAR = EXTRA_RULES.hand_support;
const SINGLE_SIDED = words(['single[- ]?(?:arm|leg)', 'one[- ]?(?:arm|leg)', 'unilateral']);
const BRACED = words(['dumbbell row', 'bent[- ]?over', 'kickback', 'renegade']);
const UPPER_GROUPS = new Set(['chest', 'back', 'shoulders', 'arms']);
const STRETCH = /stretch/i;
const ARM_STRETCH = words(['chest', 'shoulder', 'wrist', 'tricep', 'bicep', 'lat', 'arm', 'neck', 'behind head', 'doorway', 'forearm']);
const LEG_STRETCH = words(['hamstring', 'quad', 'calf', 'hip', 'figure four', 'butterfly', 'glute', 'groin', 'adductor']);
const CARDIO_ARMS = words(['row', 'elliptical', 'ski', 'air bike', 'battle', 'rope', 'box', 'punch', 'swim', 'climb', 'burpee']);
const LOADED_EQUIPMENT = new Set(['barbell', 'dumbbell', 'kettlebell', 'cable']);
const LYING = words(['lying', 'supine', 'prone', 'crunch', 'bridge', 'dead bug', 'sit[- ]?up', 'bench press', 'skull', 'pull[- ]?over', 'fly', 'flye', 'floor press', 'leg raise']);
const SEATED = words(['seated', 'sitting', 'incline', 'preacher', 'machine', 'pec deck', 'leg press', 'leg extension', 'leg curl']);
const FEET_ON_PLATFORM = words(['back extension', 'hyperextension', 'reverse hyper', 'superman']);
const LEGS_USED_CORE = words(['leg raise', 'flutter', 'scissor', 'bicycle', 'v-up', 'knee', 'jackknife', 'dead bug', 'bird dog', 'plank', 'climber', 'bear', 'crawl', 'toe', 'hollow', 'boat', 'raise', 'kick', 'heel', 'tuck', 'rollout', 'roll[- ]?out']);

/**
 * { arms, legs, loaded, handsBear, posture } for one exercise.
 * arms/legs: 'none' | 'one' (works one side at a time) | 'both'.
 * posture: 'standing' | 'seated' | 'lying'.
 */
export function limbProfile(exercise) {
  const name = String(exercise?.name || '').toLowerCase();
  const group = exercise?.muscleGroup;
  const equipment = exercise?.equipment;
  const single = SINGLE_SIDED.test(name);
  const loaded = LOADED_EQUIPMENT.has(equipment) || (equipment === 'machine' && group !== 'cardio');
  const handsBear = HANDS_BEAR.test(name);

  let arms = 'both';
  if (handsBear) arms = 'both';
  else if (STRETCH.test(name)) arms = ARM_STRETCH.test(name) ? 'one' : 'none';
  // A one-arm dumbbell row braces the other hand on a bench, so it still needs both arms.
  else if (UPPER_GROUPS.has(group)) arms = single && !BRACED.test(name) ? 'one' : 'both';
  else if (group === 'legs') arms = LOADED_EQUIPMENT.has(equipment) ? (single ? 'one' : 'both') : 'none';
  else if (group === 'core') arms = LOADED_EQUIPMENT.has(equipment) ? 'both' : 'none';
  else if (group === 'cardio') arms = CARDIO_ARMS.test(name) ? 'both' : 'none';
  else if (group === 'fullBody') arms = LEG_STRETCH.test(name) && !ARM_STRETCH.test(name) ? 'none' : 'both';

  let legs = 'both';
  // Hands-on-floor and hanging work also uses the feet or knees: keep it out of leg-out routines.
  if (handsBear) legs = 'both';
  else if (STRETCH.test(name)) legs = LEG_STRETCH.test(name) ? 'one' : 'none';
  else if (group === 'legs') legs = single ? 'one' : 'both';
  else if (group === 'core') legs = LEGS_USED_CORE.test(name) ? (single ? 'one' : 'both') : 'none';
  else if (group === 'cardio') legs = 'both';
  else if (UPPER_GROUPS.has(group)) legs = FEET_ON_PLATFORM.test(name) ? 'both' : 'none';
  else legs = handsBear ? 'both' : 'none';

  let posture = 'standing';
  if (LYING.test(name)) posture = 'lying';
  else if (SEATED.test(name) || (equipment === 'machine' && group !== 'cardio')) posture = 'seated';
  else if (STRETCH.test(name) && /seated|sitting/.test(name)) posture = 'seated';
  else if (group === 'core' && /crunch|sit|twist|hollow|boat|raise|kick|tuck|roller|dead bug|v-up/.test(name)) posture = 'lying';

  return { arms, legs, loaded, handsBear, posture };
}

/**
 * The limb tokens in `zones` that this exercise conflicts with.
 * out:   needs the limb (both-sided work), or, for a leg, anything not seated
 *        or lying; with BOTH limbs of a kind out, any use of that kind.
 * noload: puts load through the limb (weights, hands bearing weight, an
 *        upper-body lift) or, for a leg, loaded or standing single-leg work.
 */
export function limbConflicts(exercise, zones) {
  const tokens = (zones || []).filter(isLimbToken);
  if (!tokens.length) return [];
  const profile = limbProfile(exercise);
  const out = { arm: new Set(), leg: new Set() };
  for (const token of tokens) {
    const [, level, side, limb] = /^(out|noload):(left|right)_(arm|leg)$/.exec(token);
    if (level === 'out') out[limb].add(side);
  }
  const conflicts = [];
  for (const token of tokens) {
    const [, level, , limb] = /^(out|noload):(left|right)_(arm|leg)$/.exec(token);
    const use = limb === 'arm' ? profile.arms : profile.legs;
    if (level === 'out') {
      const bothOut = out[limb].size === 2;
      if (limb === 'arm') {
        if (bothOut ? use !== 'none' : use === 'both') conflicts.push(token);
      } else if (use !== 'none' || !['seated', 'lying'].includes(profile.posture) || exercise?.equipment === 'barbell') {
        // A leg that cannot bear weight: only seated or lying work, no legs, no
        // free barbell (needs foot drive and a spotter).
        conflicts.push(token);
      }
    } else if (limb === 'arm') {
      if (use !== 'none' && (profile.loaded || profile.handsBear || UPPER_GROUPS.has(exercise?.muscleGroup))) {
        conflicts.push(token);
      }
    } else if (use !== 'none' && (profile.loaded || profile.posture === 'standing')) {
      conflicts.push(token);
    }
  }
  return conflicts;
}
