// Groups the routine's foods for a shopping list. A food that is not listed
// here falls into "other", and a test fails if a catalogue food is missing, so
// a new option cannot silently land in the wrong aisle.

export const GROUP_ORDER = ['vegetables', 'fruit', 'grains_pulses', 'protein_dairy', 'nuts_seeds', 'dishes', 'other'];

export const GROUP_TITLES = {
  vegetables: 'Vegetables',
  fruit: 'Fruit',
  grains_pulses: 'Grains, breads, dals and pulses',
  protein_dairy: 'Dairy, eggs and meat',
  nuts_seeds: 'Nuts and seeds',
  dishes: 'Dishes to cook at home',
  other: 'Other',
};

const LISTS = {
  vegetables: ['Lemon', 'Tomato', 'Onion', 'Carrot', 'Cabbage', 'Cauliflower', 'French beans', 'Bottle gourd (lauki)', 'Capsicum', 'Broccoli, cooked', 'Palak / spinach', 'Mixed salad (cucumber, tomato, carrot)'],
  fruit: ['Apple', 'Guava', 'Papaya', 'Pomegranate'],
  grains_pulses: ['Oats, rolled (dry)', 'Bread, brown', 'Multigrain roti', 'Roti / chapati', 'Jowar roti', 'Rice, cooked (white)', 'Moong dal, cooked', 'Toor dal, cooked', 'Rajma, cooked', 'Chana, cooked', 'Soya chunks, cooked', 'Sprouts (moong/chana)'],
  protein_dairy: ['Milk, toned', 'Curd / dahi', 'Chaas', 'Paneer', 'Egg, whole (boiled)', 'Chicken breast, cooked'],
  nuts_seeds: ['Almonds', 'Peanuts', 'Walnuts', 'Pumpkin seeds (kharbuja)', 'Chia seeds', 'Flaxseed (alsi)', 'Peanut butter'],
  dishes: ['Besan chilla', 'Idli', 'Sambar', 'Upma, cooked', 'Poha, cooked', 'Khichdi', 'Paneer bhurji', 'Omelette, cooked', 'Egg bhurji', 'Bhindi masala', 'Chole', 'Rajma curry', 'Palak paneer', 'Mixed vegetable curry', 'Egg curry', 'Chicken curry, home style', 'Fish curry', 'Chicken tikka, cooked', 'Paneer tikka', 'Vegetable pulao'],
  other: ['Green tea', 'Coffee, black', 'Chai, black', 'Popcorn, plain'],
};

export const FOOD_GROUP = new Map(Object.entries(LISTS).flatMap(([g, foods]) => foods.map((f) => [f, g])));

/** Foods that are not bought (tap water). */
export const NOT_SHOPPED = new Set(['Water']);

const roundTo = (g) => Math.max(10, Math.round(g / 10) * 10);

/**
 * `picks` is a list of { food, grams } (one entry per item per planned meal).
 * Returns groups in aisle order, each with its foods summed and rounded.
 */
export function aggregate(picks) {
  const sums = new Map();
  for (const p of picks) {
    if (NOT_SHOPPED.has(p.food)) continue;
    sums.set(p.food, (sums.get(p.food) ?? 0) + p.grams);
  }
  const groups = new Map(GROUP_ORDER.map((g) => [g, []]));
  for (const [food, grams] of sums) groups.get(FOOD_GROUP.get(food) ?? 'other').push({ food, grams: roundTo(grams) });
  return GROUP_ORDER.map((key) => ({
    key,
    title: GROUP_TITLES[key],
    items: groups.get(key).sort((a, b) => a.food.localeCompare(b.food)),
  })).filter((g) => g.items.length > 0);
}
