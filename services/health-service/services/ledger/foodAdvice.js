// Plain-language eating tips attached to a food, as keys the app translates.
//
// PROVISIONAL, like the other condition-aware rules: the wording and the rule
// need the clinical partner's sign-off. The tips are about how to eat the food,
// never about a medicine.
//
// Shown only to people with a diabetes or prediabetes condition on their
// profile (see adviceForUser). The tips are about glycaemic response, so they
// are not shown to everyone.
//
// Fruit: two tips, shown for every whole fruit.
//   fruit_with_fibre          have it with something high in fibre (nuts, seeds,
//                             oats, or as part of a meal). Fibre and protein
//                             slow how fast the sugar is absorbed.
//   fruit_not_empty_stomach   better after a meal than on an empty stomach, for
//                             the same reason.

// Whole fruit only. A food whose name STARTS with one of these, and is not a
// juice, shake, preserve, dessert or the unripe banana used as a vegetable.
const FRUITS = [
  'banana', 'apple', 'orange', 'papaya', 'guava', 'mango', 'pomegranate', 'watermelon', 'muskmelon',
  'chikoo', 'sapodilla', 'jamun', 'sitaphal', 'custard apple', 'grapes', 'kiwi', 'pineapple', 'pear',
  'peach', 'plum', 'lychee', 'litchi', 'strawberr', 'blueberr', 'cherr', 'fig', 'dates', 'raisins',
];
const START = new RegExp(`^(?:${FRUITS.join('|')})`, 'i');
const NOT_WHOLE = /\b(juice|shake|milkshake|smoothie|jam|murabba|squash|candy|cake|pie|tart|halwa|kheer|payasam|pudding|ice cream|chutney|pickle|sauce|raita|lassi|ladoo|burfi|souffle|stewed|syrup|dosa|rice|raw|unripe|powder)\b/i;

export function isWholeFruit(food) {
  const name = String(food?.name ?? '').trim();
  return START.test(name) && !NOT_WHOLE.test(name);
}

export function adviceFor(food) {
  return isWholeFruit(food) ? ['fruit_with_fibre', 'fruit_not_empty_stomach'] : [];
}

// The tips a given user should see. `clinical` is the result of
// loadClinicalContext: null unless the profile has a diabetes or prediabetes
// condition, so everyone else gets nothing.
export function adviceForUser(food, clinical) {
  return clinical ? adviceFor(food) : [];
}
