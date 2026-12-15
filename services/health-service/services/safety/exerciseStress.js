// What body parts and movements an exercise loads, worked out from its name,
// muscle group, primary muscles and equipment.
//
// WHY RULES: the third-party RepDB safety tags (`knee_safe` ...) match only
// ~180 of the ~1,040 exercises in our library, and none cover elbow, wrist or
// neck. Rules cover every exercise, including ones staff add later.
//
// This is a conservative screen, not a diagnosis. A tag means "this exercise
// puts notable load there", so a person who flagged that area is moved to a
// gentler alternative. Absence of a tag is not a promise of safety. The rule
// lists below are the part a clinician reviews: keep them as plain data.
//
// REVIEW STATUS: written by engineering; clinician sign-off confirmed by the
// product owner on 2026-12-15. Any change to the rule lists below needs a new
// review: update RULES_REVIEW_STATUS back to 'pending_clinician_review' until
// it has one.
import { readFileSync } from 'node:fs';
import {
  EXTRA_ZONES, EXTRA_MOVEMENTS, extraStressTags, isLimbToken, limbConflicts,
} from './limbModel.js';

export const RULES_REVIEW_STATUS = 'clinician_approved_2026-12-15';

// Body zones (match PersonalisationProfile.injuryZones) ...
export const BODY_ZONES = ['knee', 'shoulder', 'lower_back', 'wrist', 'neck', 'elbow', ...EXTRA_ZONES];
// ... and movements the onboarding "Movements to avoid" chips map to.
export const MOVEMENT_TAGS = ['impact', 'overhead', 'bend_twist', 'grip', ...EXTRA_MOVEMENTS];
export const STRESS_TAGS = [...BODY_ZONES, ...MOVEMENT_TAGS];

const words = (list) => new RegExp(`(?:^|[^a-z])(?:${list.join('|')})`, 'i');

// Each rule is tested against the lower-cased exercise name.
const NAME_RULES = {
  knee: words([
    'squat', 'lunge', 'leg extension', 'leg press', 'step[- ]?up', 'step[- ]?down', 'hack squat',
    'sissy', 'pistol', 'wall sit', 'split', 'jump', 'hop', 'bound', 'box squat', 'box step', 'burpee', 'skater',
    'sprint', 'run', 'jog', 'plyo', 'thruster', 'kneel', 'knee push', 'stair', 'high knees',
    'jumping jack', 'duck walk',
  ]),
  impact: words([
    'jump', 'hop', 'bound', 'burpee', 'skater', 'sprint', 'run', 'jog', 'plyo', 'skipping',
    'jumping jack', 'jack', 'high knees', 'box jump', 'clap', 'depth', 'tuck jump', 'squat thrust',
  ]),
  lower_back: words([
    'deadlift', 'good[- ]?morning', 'bent[- ]?over', 'barbell row', 'pendlay', 't-bar', 'back extension',
    'hyperextension', 'superman', 'clean', 'snatch', 'swing', 'jefferson', 'sit[- ]?up', 'russian twist',
    'windmill', 'rack pull', 'reverse hyper', 'back squat', 'barbell squat', 'front squat', 'overhead squat',
    'zercher', 'jerk', 'v-up', 'jackknife', 'toe touch',
  ]),
  bend_twist: words([
    'twist', 'rotation', 'rotate', 'windmill', 'wood ?chop', 'side bend', 'crunch', 'sit[- ]?up',
    'good[- ]?morning', 'bent[- ]?over', 'deadlift', 'back extension', 'hyperextension', 'superman',
    'bicycle', 'jackknife', 'v-up', 'toe touch', 'roll', 'cat[- ]?cow', 'flexion', 'swing', 'clean', 'snatch',
  ]),
  overhead: words([
    'overhead', 'military', 'shoulder press', 'push press', 'arnold', 'snatch', 'jerk', 'handstand',
    'pike push', 'behind[- ]the[- ]neck', 'pull[- ]?over', 'pull[- ]?up', 'pullup', 'chin[- ]?up', 'chinup',
    'muscle[- ]?up', 'pulldown', 'pull[- ]down', 'hang', 'toes to bar', 'thruster', 'wall ball', 'halo',
    'lat pull', 'press up to', 'reach up', 'y raise',
  ]),
  shoulder: words([
    'overhead', 'military', 'shoulder press', 'push press', 'arnold', 'snatch', 'jerk', 'handstand',
    'pike push', 'behind[- ]the[- ]neck', 'upright row', 'dip', 'muscle[- ]?up', 'thruster', 'wall ball',
    'bench dip', 'clean',
  ]),
  wrist: words([
    'push[- ]?up', 'press[- ]?up', 'plank', 'handstand', 'burpee', 'bear crawl', 'crawl', 'mountain climber',
    'wrist', 'forearm', 'clean', 'snatch', 'front squat', 'front rack', 'farmer', 'dip', 'gripper',
    'pull[- ]?up', 'chin[- ]?up', 'pike', 'wrestler bridge', 'back bridge', 'inchworm', 'walkout', 'wheel',
  ]),
  grip: words([
    'push[- ]?up', 'press[- ]?up', 'plank', 'handstand', 'burpee', 'crawl', 'mountain climber', 'dip',
    'deadlift', 'farmer', 'carry', 'hang', 'pull[- ]?up', 'chin[- ]?up', 'row', 'shrug', 'swing', 'clean',
    'snatch', 'pinch', 'gripper', 'rack pull', 'wrist', 'forearm', 'towel', 'muscle[- ]?up',
  ]),
  neck: words([
    'shrug', 'neck', 'bridge', 'headstand', 'behind[- ]the[- ]neck', 'upright row', 'back squat',
    'barbell squat', 'good[- ]?morning', 'sit[- ]?up', 'crunch', 'overhead', 'military', 'shoulder press',
    'push press', 'jerk', 'handstand', 'trap',
  ]),
  elbow: words([
    'curl', 'tricep', 'bicep', 'skull', 'push[- ]?down', 'pushdown', 'dip', 'close[- ]grip',
    'pull[- ]?up', 'chin[- ]?up', 'muscle[- ]?up', 'preacher', 'hammer', 'french press', 'overhead extension',
    'forearm', 'wrist', 'diamond', 'zottman', 'spider',
  ]),
};

// Names that look like a rule hit but are not (a hanging "knee raise" works the
// hips, not the knees; a "leg extension" is not a back extension).
const NAME_EXCEPTIONS = {
  knee: [words(['knee raise', 'knee tuck', 'knee[- ]to', 'knees to', 'knee drive', 'hip thrust'])],
  elbow: [words(['leg extension', 'back extension', 'hip extension', 'glute kickback', 'donkey kickback', 'leg curl', 'hamstring curl', 'nordic'])],
  lower_back: [words(['hip thrust', 'glute bridge'])],
  wrist: [words(['glute bridge', 'hip bridge'])],
  neck: [words(['glute bridge', 'hip bridge'])],
  impact: [words(['no[- ]jump', 'low[- ]impact', 'step jack', 'seal jack'])],
};

const ARM_MUSCLES = /bicep|tricep|forearm|brachi/i;

function normName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The stress tags for one exercise. Pure; accepts a DB row or a catalogue entry. */
export function stressTagsFor(exercise) {
  const name = String(exercise?.name || '').toLowerCase();
  const tags = new Set();
  for (const [tag, rule] of Object.entries(NAME_RULES)) {
    if (!rule.test(name)) continue;
    if ((NAME_EXCEPTIONS[tag] || []).some((exception) => exception.test(name))) continue;
    tags.add(tag);
  }
  // Arm-isolation work is elbow work even when the name does not say "curl".
  if (exercise?.muscleGroup === 'arms' && !/wrist|forearm|neck/i.test(name)) tags.add('elbow');
  if ((exercise?.primaryMuscles || []).some((m) => ARM_MUSCLES.test(m)) && !/wrist|forearm/i.test(name)) tags.add('elbow');
  // Plyometrics and cardio jumps always count as impact.
  if (/plyo|jump/.test(name)) tags.add('impact');
  // Zones and movements added for injury intake (limbModel.js; review pending).
  for (const tag of extraStressTags(exercise)) tags.add(tag);
  return tags;
}

let safeTags = null;
function loadSafeTags() {
  if (!safeTags) {
    safeTags = new Map(Object.entries(JSON.parse(
      readFileSync(new URL('../../prisma/catalogue/exerciseSafeTags.json', import.meta.url), 'utf8'),
    )));
  }
  return safeTags;
}

/**
 * Third-party (RepDB) tags saying an exercise is gentler on a zone, e.g.
 * ['knee_safe']. Used only to PREFER an alternative; it never overrides a
 * stress rule above, because a missed warning is the worse mistake.
 */
export function externalSafeTagsFor(exercise) {
  return loadSafeTags().get(normName(exercise?.name)) || [];
}

/** Zones/movements (from the user's list) that this exercise loads. */
export function conflictsWith(exercise, zones) {
  if (!zones?.length) return [];
  const tags = stressTagsFor(exercise);
  // Limb tokens ('out:left_arm') are judged by what the exercise needs, not by tag.
  return [
    ...zones.filter((zone) => !isLimbToken(zone) && tags.has(zone)),
    ...limbConflicts(exercise, zones),
  ];
}
