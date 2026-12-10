// One place for the three goal vocabularies and how they translate.
//
// The app asks "what are you here for?" in three places that grew separately:
//   1. onboarding fitnessGoals (auth-service enum): weight_loss, muscle_gain ...
//   2. health profile "brought here" motivations: lose_weight, build_muscle ...
//   3. the ledger's nutrition goal (HealthGoal.goals): lose_fat, build_muscle ...
// Each had its own private translation table, so an answer in one place was
// not reused in the others. These tables are the single source; callers import
// them instead of keeping copies. Translation is for PREFILL only — nothing
// here writes a HealthGoal, so the snapshot contract is untouched.

// Motivation (health profile) -> onboarding fitness goal / wellness focus.
export const BROUGHT_HERE_TO_FITNESS = Object.freeze({
  lose_weight: 'weight_loss',
  build_muscle: 'muscle_gain',
  get_fitter: 'general_fitness',
  stay_consistent: 'whole_health',
  feel_better: 'whole_health',
});

// Onboarding fitness goal -> ledger nutrition goal. Only goals whose meaning
// is equivalent are mapped; flexibility, rehab and wellness stay unmapped.
export const FITNESS_TO_LEDGER = Object.freeze({
  weight_loss: 'lose_fat',
  muscle_gain: 'build_muscle',
  general_fitness: 'general_health',
  sports_training: 'endurance',
});

// Ledger goals that imply training; hidden from non-training personas.
export const TRAINING_LEDGER_GOALS = Object.freeze(['build_muscle', 'recomp', 'endurance']);

/** Distinct ledger goals for a list of onboarding fitness goals. */
export function ledgerGoalsFromFitness(fitnessGoals) {
  return [...new Set((fitnessGoals || []).map((g) => FITNESS_TO_LEDGER[g]).filter(Boolean))];
}

/** Distinct onboarding fitness goals for a list of "brought here" answers. */
export function fitnessGoalsFromBroughtHere(broughtHere) {
  return [...new Set((broughtHere || []).map((k) => BROUGHT_HERE_TO_FITNESS[k]).filter(Boolean))];
}
