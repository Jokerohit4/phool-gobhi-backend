// The week used when no model answers: a different, complete session each day,
// never one session copied. Exercise names are English, as in the library.

const reps = (name, count) => ({ name, sets: 3, reps: count });
const hold = (name, seconds) => ({ name, sets: 2, seconds });
const warm = (name) => ({ name, sets: 1, seconds: 300 });

const SPLITS = {
  gym: [
    ['Push: chest, shoulders, triceps', [warm('Easy cardio warm-up'), reps('Machine chest press', 10), reps('Dumbbell shoulder press', 10), reps('Cable triceps pushdown', 12), hold('Plank', 30)]],
    ['Pull: back and biceps', [warm('Rowing machine warm-up'), reps('Lat pulldown', 10), reps('Seated row', 10), reps('Dumbbell curl', 12), hold('Dead bug hold', 30)]],
    ['Legs and glutes', [warm('Cycle warm-up'), reps('Leg press', 10), reps('Leg curl', 12), reps('Calf raise', 15), hold('Wall sit', 30)]],
    ['Upper body', [warm('Easy cardio warm-up'), reps('Incline dumbbell press', 10), reps('Cable row', 10), reps('Lateral raise', 12), hold('Side plank', 20)]],
    ['Full body and conditioning', [warm('Incline walk warm-up'), reps('Goblet squat', 10), reps('Cable chest press', 10), reps('Back extension', 12), hold('Farmer carry', 30)]],
  ],
  home: [
    ['Push and core', [warm('March in place warm-up'), reps('Incline push-up', 10), reps('Pike shoulder press', 8), reps('Chair triceps dip', 8), hold('Plank', 25)]],
    ['Legs and glutes', [warm('March in place warm-up'), reps('Chair sit-to-stand', 12), reps('Glute bridge', 12), reps('Reverse lunge', 8), hold('Wall sit', 25)]],
    ['Back and posture', [warm('Arm circles warm-up'), reps('Towel row', 12), reps('Prone Y raise', 10), reps('Bird dog', 8), hold('Superman hold', 20)]],
    ['Full body', [warm('Step-up warm-up'), reps('Bodyweight squat', 12), reps('Wall push-up', 12), reps('Dead bug', 10), hold('Side plank', 20)]],
    ['Balance and mobility', [warm('Easy mobility warm-up'), reps('Hip hinge', 10), reps('Standing calf raise', 15), hold('Single-leg balance', 30), hold('Chest doorway stretch', 30)]],
  ],
  outdoors: [
    ['Push and core', [warm('Brisk walk warm-up'), reps('Bench incline push-up', 10), reps('Bench triceps dip', 8), reps('Shoulder tap', 10), hold('Plank', 25)]],
    ['Legs and glutes', [warm('Brisk walk warm-up'), reps('Bench step-up', 10), reps('Walking lunge', 10), reps('Glute bridge', 12), hold('Wall sit', 25)]],
    ['Back and posture', [warm('Arm circles warm-up'), reps('Low-bar row', 8), reps('Prone Y raise', 10), reps('Bird dog', 8), hold('Bar hang', 15)]],
    ['Conditioning', [warm('Brisk walk warm-up'), reps('Bodyweight squat', 15), reps('Incline push-up', 10), reps('Mountain climber', 12), hold('Side plank', 20)]],
    ['Balance and mobility', [warm('Easy mobility warm-up'), reps('Hip hinge', 10), reps('Standing calf raise', 15), hold('Single-leg balance', 30), hold('Hamstring stretch', 30)]],
  ],
  sports: [
    ['Practice and skills', [warm('Sport warm-up'), hold('Practise a familiar drill', 300), reps('Skater hop', 8), hold('Calf stretch', 30)]],
    ['Strength for sport', [warm('Dynamic warm-up'), reps('Bodyweight squat', 12), reps('Push-up', 8), reps('Reverse lunge', 8), hold('Plank', 25)]],
    ['Core and balance', [warm('Easy jog warm-up'), reps('Dead bug', 10), reps('Glute bridge', 12), hold('Single-leg balance', 30), hold('Side plank', 20)]],
    ['Speed and agility', [warm('Dynamic warm-up'), hold('Ladder footwork', 60), reps('Jump squat', 8), reps('Shuttle run', 6), hold('Hip flexor stretch', 30)]],
    ['Mobility and recovery', [warm('Easy walk warm-up'), reps('Hip hinge', 10), reps('Shoulder circles', 10), hold('Child pose', 30), hold('Hamstring stretch', 30)]],
  ],
};

// Supported moves only, for anyone a hard session or a long hold could hurt.
const GENTLE = [
  ['Gentle legs and balance', [warm('Easy walk warm-up'), reps('Chair sit-to-stand', 8), reps('Calf raise', 10), hold('Supported balance hold', 20)]],
  ['Gentle upper body', [warm('Shoulder circles warm-up'), reps('Wall push-up', 8), reps('Seated band row', 10), reps('Seated arm raise', 8)]],
  ['Gentle core and posture', [warm('Easy walk warm-up'), reps('Seated march', 10), reps('Wall angel', 8), hold('Seated posture hold', 15)]],
  ['Gentle mobility', [warm('Easy walk warm-up'), reps('Ankle circles', 10), reps('Seated knee extension', 8), hold('Chest stretch', 20)]],
  ['Gentle full body', [warm('Easy walk warm-up'), reps('Supported step-up', 6), reps('Wall push-up', 8), hold('Calf stretch', 20)]],
];

export function splitSessions(place, count, { gentle = false, sets } = {}) {
  const week = gentle ? GENTLE : SPLITS[place] ?? SPLITS.home;
  return week.slice(0, Math.max(0, Math.min(count, week.length))).map(([title, exercises]) => ({
    title,
    exercises: exercises.map((exercise) => ({
      ...exercise,
      sets: exercise.sets === 1 ? 1 : Math.min(exercise.sets, sets ?? (gentle ? 2 : 3)),
    })),
  }));
}

export const allSplits = () => Object.fromEntries(Object.keys(SPLITS).map((place) => [place, splitSessions(place, 5)]));
