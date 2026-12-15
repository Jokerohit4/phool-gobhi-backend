// What the person tells us about an injury, validated, turned into the
// constraints the exercise rules understand, and read from plain words.
//
// Nothing here diagnoses. A restriction is "what to avoid and for how long",
// as the person (or their doctor) described it. A doctor's instruction always
// wins over anything the app suggests, and the response says so.
//
// The plain-words reader is deliberately a keyword reader that runs on our own
// server: injury descriptions are health data, so they are never sent to an
// outside model, and the reading is always shown back for the person to
// confirm or edit before anything is saved.
//
// REVIEW STATUS: written by engineering, NOT yet reviewed by the clinician
// (body-part mapping, levels, red flags, wording of the keyword lists).
import { limbToken } from './limbModel.js';

export const INJURY_RULES_REVIEW_STATUS = 'pending_clinician_review';

export const SIDES = ['left', 'right', 'both', 'na'];
export const CONDITIONS = ['pain', 'fracture_cast', 'post_surgery', 'sprain_strain', 'stiffness', 'weakness', 'numbness', 'other'];
// easy: go gentle on the area. no_load: it may move, but no weight through it.
// out: out of action (cast, sling, cannot move it).
export const LEVELS = ['easy', 'no_load', 'out'];
export const MOVEMENT_CHOICES = [
  'push', 'pull', 'overhead', 'grip', 'bend_twist', 'squat_lunge', 'impact', 'hand_support',
];
export const RED_FLAGS = [
  'unseen_recent_injury', 'numbness_tingling', 'visible_deformity', 'hot_red_swollen',
  'severe_sudden_pain', 'chest_pain_breathless',
];

// body part -> body-zone tags, limb (when it is an arm or a leg), midline flag.
export const BODY_PARTS = {
  shoulder:   { zones: ['shoulder'], limb: 'arm' },
  elbow:      { zones: ['elbow'], limb: 'arm' },
  wrist_hand: { zones: ['wrist', 'grip'], limb: 'arm' },
  whole_arm:  { zones: ['shoulder', 'elbow', 'wrist', 'grip'], limb: 'arm' },
  neck:       { zones: ['neck'], limb: null, midline: true, outAdds: ['overhead', 'impact'] },
  upper_back: { zones: ['overhead', 'bend_twist'], limb: null, midline: true, outAdds: ['impact', 'pull'] },
  lower_back: { zones: ['lower_back', 'bend_twist'], limb: null, midline: true, outAdds: ['impact', 'overhead'] },
  hip:        { zones: ['hip'], limb: 'leg' },
  knee:       { zones: ['knee'], limb: 'leg' },
  ankle_foot: { zones: ['ankle', 'impact'], limb: 'leg' },
  whole_leg:  { zones: ['hip', 'knee', 'ankle', 'impact'], limb: 'leg' },
};

const MAX_NOTE = 500;
const MAX_END_DAYS = 730;

const fail = (message) => { const err = new Error(message); err.status = 400; return err; };

/** Default level for a condition when the person does not choose one. */
export const defaultLevel = (condition) => (
  condition === 'fracture_cast' || condition === 'post_surgery' ? 'out'
    : condition === 'sprain_strain' ? 'no_load' : 'easy');

/** Validate and normalise a restriction payload. Throws a 400-status Error. */
export function validateRestriction(body, { now = new Date() } = {}) {
  const b = body || {};
  if (!BODY_PARTS[b.bodyPart]) throw fail(`bodyPart must be one of: ${Object.keys(BODY_PARTS).join(', ')}`);
  const part = BODY_PARTS[b.bodyPart];
  let side = b.side ?? (part.midline ? 'na' : undefined);
  if (part.midline) side = 'na';
  if (!SIDES.includes(side) || (!part.midline && side === 'na')) throw fail('side must be left, right or both');
  const condition = b.condition ?? 'pain';
  if (!CONDITIONS.includes(condition)) throw fail(`condition must be one of: ${CONDITIONS.join(', ')}`);
  const level = b.level ?? defaultLevel(condition);
  if (!LEVELS.includes(level)) throw fail(`level must be one of: ${LEVELS.join(', ')}`);
  const movements = [...new Set(Array.isArray(b.movements) ? b.movements : [])];
  if (movements.some((m) => !MOVEMENT_CHOICES.includes(m))) throw fail(`movements must be a subset of: ${MOVEMENT_CHOICES.join(', ')}`);
  const redFlags = [...new Set(Array.isArray(b.redFlags) ? b.redFlags : [])];
  if (redFlags.some((f) => !RED_FLAGS.includes(f))) throw fail(`redFlags must be a subset of: ${RED_FLAGS.join(', ')}`);
  let expectedEndOn = null;
  if (b.expectedEndOn != null && b.expectedEndOn !== '') {
    const d = new Date(b.expectedEndOn);
    if (Number.isNaN(d.getTime())) throw fail('expectedEndOn must be a date');
    if (d.getTime() > now.getTime() + MAX_END_DAYS * 86_400_000) throw fail('expectedEndOn is too far away');
    expectedEndOn = d;
  }
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, MAX_NOTE) || null : null;
  return {
    bodyPart: b.bodyPart, side, condition, level, movements, redFlags,
    seenDoctor: b.seenDoctor === true, expectedEndOn, note,
  };
}

/**
 * Who should see a doctor before anything else. Never a diagnosis: it only
 * says the app should not build a routine yet.
 */
export function needsDoctor(restriction) {
  if ((restriction.redFlags || []).length) return true;
  return ['fracture_cast', 'post_surgery'].includes(restriction.condition) && restriction.seenDoctor === false;
}

/** The constraint tokens ('elbow', 'impact', 'out:left_arm', ...) for one restriction. */
export function constraintsFor(restriction) {
  const part = BODY_PARTS[restriction.bodyPart];
  if (!part) return [];
  // A red flag or an unexamined injury is treated as the stricter level.
  const level = needsDoctor(restriction) && restriction.level === 'easy' ? 'no_load' : restriction.level;
  const tokens = new Set([...part.zones, ...(restriction.movements || [])]);
  if (level !== 'easy') {
    if (part.limb) {
      const sides = restriction.side === 'both' ? ['left', 'right'] : [restriction.side];
      for (const side of sides) tokens.add(limbToken(level === 'out' ? 'out' : 'noload', side, part.limb));
    }
    if (level === 'out') {
      tokens.add('impact');
      for (const extra of part.outAdds || []) tokens.add(extra);
    }
  }
  return [...tokens];
}

/** Merged constraint tokens for every active restriction. */
export const constraintsForAll = (restrictions) => [...new Set(
  (restrictions || []).filter((r) => r.status !== 'resolved').flatMap(constraintsFor),
)];

// ---- plain-words reader --------------------------------------------------
const PART_WORDS = [
  ['elbow', /elbow|kohni|kehuni/],
  ['wrist_hand', /wrist|hand|finger|thumb|palm|kalai|haath|hath|ungli/],
  ['shoulder', /shoulder|collar ?bone|kandha|kandhe/],
  ['whole_arm', /forearm|upper arm|\barm\b|\barms\b|bazu|baju/],
  ['neck', /neck|gardan|cervical/],
  ['upper_back', /upper back|mid back|shoulder blade/],
  ['lower_back', /lower back|lumbar|tail ?bone|\bback\b|kamar|spine|slipped disc|sciatica/],
  ['hip', /\bhip|groin|pelvi/],
  ['knee', /knee|ghutna|ghutne|acl|meniscus/],
  ['ankle_foot', /ankle|foot|feet|heel|toe\b|toes\b|plantar|pair ka|ediyan/],
  ['whole_leg', /\bleg\b|\blegs\b|thigh|hamstring|calf|shin|tang\b|jaangh/],
];
const SIDE_WORDS = [
  ['left', /\bleft\b|\bbaya\b|\bbayan\b|\bbaayan\b|\blt\b/],
  ['right', /\bright\b|\bdaya\b|\bdayan\b|\bdaayan\b|\brt\b/],
];
const CONDITION_WORDS = [
  ['fracture_cast', /fractur|broken|broke\b|crack|\bcast\b|plaster|sling|splint|bone/],
  ['post_surgery', /surgery|operat|post[- ]?op|stitch|replacement|reconstruct/],
  ['sprain_strain', /sprain|strain|torn|tear|ligament|twist(ed)? my|pulled|dislocat/],
  ['numbness', /numb|tingl|pins and needles|can'?t feel|cannot feel/],
  ['stiffness', /stiff|frozen|locked|restricted|limited (range|motion)|can'?t (move|bend|straighten|lift|rotate)|cannot (move|bend|straighten|lift|rotate)|not able to move|unable to move/],
  ['weakness', /weak|giving way|gives way|unstable/],
  ['pain', /pain|hurt|ache|sore|pinch|inflam|tendon|arthrit|swell|swollen/],
];
const OUT_WORDS = /cast|plaster|sling|splint|can'?t move|cannot move|not able to move|unable to move|immobil|fractur|broken|dislocat|post[- ]?op|surgery/;
const MOVEMENT_WORDS = [
  ['overhead', /overhead|above (my )?head|raise (my )?arm|reach up|shoulder press/],
  ['push', /\bpush|\bpress|push[- ]?up|bench|dips?\b/],
  ['pull', /\bpull|\brow\b|\bcurl|chin[- ]?up|lat /],
  ['grip', /grip|grab|hold|carry|deadlift|hang/],
  ['bend_twist', /bend|twist|rotat|forward fold|bending/],
  ['squat_lunge', /squat|lunge|stairs|kneel|step[- ]?up|sit down|stand up|crouch/],
  ['impact', /jump|run|running|jog|hop|impact|landing|sprint/],
  ['hand_support', /weight on (my )?hand|plank|crawl|on all fours|hands? on (the )?floor/],
];
const FLAG_WORDS = [
  ['numbness_tingling', /numb|tingl|pins and needles|can'?t feel|cannot feel/],
  ['visible_deformity', /deform|bent wrong|bone (is )?(visible|showing|sticking)|crooked|out of place/],
  ['hot_red_swollen', /(red|hot|warm).{0,20}(swollen|swelling)|(swollen|swelling).{0,20}(red|hot|warm)|fever|pus/],
  ['severe_sudden_pain', /severe|unbearable|excruciating|sudden(ly)? .{0,15}pain|\bsnap|\bpop\b/],
  ['chest_pain_breathless', /chest pain|short(ness)? of breath|breathless|dizzy|faint/],
];

const clauses = (text) => String(text || '').toLowerCase().split(/[.;\n]|,|\band\b|\baur\b|\bwith\b|\bbut\b/).map((s) => s.trim()).filter(Boolean);
const first = (table, text) => table.find(([, re]) => re.test(text))?.[0] ?? null;
const all = (table, text) => table.filter(([, re]) => re.test(text)).map(([key]) => key);

/**
 * Read plain words into proposed restrictions and red flags. Always returns a
 * proposal for the person to confirm; `understood` is false when no body part
 * was recognised, so the app asks them to pick one instead of guessing.
 */
export function interpretText(text) {
  const full = String(text || '').toLowerCase();
  const redFlags = all(FLAG_WORDS, full);
  const proposals = [];
  let lastSide = first(SIDE_WORDS, full);
  for (const clause of clauses(full)) {
    const bodyPart = first(PART_WORDS, clause);
    if (!bodyPart) continue;
    const part = BODY_PARTS[bodyPart];
    const side = part.midline ? 'na' : first(SIDE_WORDS, clause) ?? lastSide ?? 'both';
    if (!part.midline) lastSide = first(SIDE_WORDS, clause) ?? lastSide;
    const condition = first(CONDITION_WORDS, clause) ?? first(CONDITION_WORDS, full) ?? 'pain';
    const level = OUT_WORDS.test(clause) ? 'out' : defaultLevel(condition);
    const movements = all(MOVEMENT_WORDS, clause).filter((m) => MOVEMENT_CHOICES.includes(m));
    if (!proposals.some((p) => p.bodyPart === bodyPart && p.side === side)) {
      proposals.push({ bodyPart, side, condition, level, movements });
    }
  }
  // "arms" with no more detail is the whole arm; a more specific part wins.
  const specific = proposals.filter((p) => !(p.bodyPart === 'whole_arm' && proposals.some((q) => q !== p && BODY_PARTS[q.bodyPart].limb === 'arm' && q.side === p.side)));
  return { understood: specific.length > 0, proposals: specific, redFlags };
}
