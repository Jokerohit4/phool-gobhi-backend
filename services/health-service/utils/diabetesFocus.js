// Whether Home should lead with the glucose/HbA1c experience.
//
// It used to follow one signal only: a goal plan of type 'glucose'. A person
// who told us in the guidance flow that they have diabetes or prediabetes, but
// had not built a glucose plan, therefore saw the generic Home, and the answer
// they gave changed nothing. Both signals count now: an explicit, still-true
// condition answer, or a glucose goal plan.
export const DIABETES_CONDITION_TYPES = ['diabetes', 'prediabetes'];

export function hasDiabetesFocus({ goalPlan, guidance } = {}) {
  if (goalPlan?.draft?.type === 'glucose') return true;
  return guidance?.hasCondition === true && DIABETES_CONDITION_TYPES.includes(guidance?.conditionType);
}
