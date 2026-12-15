// "Heads up, this may contain something you told us you are allergic to."
//
// Allergies are collected in the health profile and the ledger setup.
//
// TWO USES, TWO RULES:
//  - Food LOG and SEARCH: warn only, never hide. An allergy list that silently
//    removed foods would make the log lie about what someone ate.
//  - Food SUGGESTIONS (the diet routine): foods that may contain an allergen
//    are left out (see diet/dietRoutine.js). A suggestion nobody asked to see
//    is not a record, so nothing is misreported by omitting it.
//
// It is a name-and-recipe heuristic and says so. It reads the food's name,
// aliases, search text and ingredient names, plus a reviewed table for common
// dishes (foodAllergens.js), not a verified ingredient list, and the client
// words it as "may contain". A missing warning is therefore never a guarantee
// of safety.
import { curatedAllergensFor } from './foodAllergens.js';

// What each allergen chip (COMMON_ALLERGENS) looks like in a food name.
const KEYWORDS = {
  peanuts: ['peanut', 'groundnut', 'moongphali', 'mungfali'],
  tree_nuts: ['almond', 'cashew', 'walnut', 'pistachio', 'hazelnut', 'pecan', 'badam', 'kaju', 'akhrot', 'pista'],
  milk: ['milk', 'paneer', 'curd', 'dahi', 'cheese', 'butter', 'ghee', 'cream', 'lassi', 'yogurt', 'yoghurt', 'khoya', 'whey', 'kheer', 'raita', 'chaas', 'buttermilk'],
  egg: ['egg', 'omelet', 'omelette', 'anda', 'bhurji'],
  wheat_gluten: ['wheat', 'roti', 'chapati', 'chapatti', 'paratha', 'naan', 'bread', 'atta', 'maida', 'pasta', 'noodle', 'sooji', 'semolina', 'rava', 'dalia', 'seitan', 'puri', 'poori', 'bhatura', 'kulcha'],
  soy: ['soy', 'soya', 'tofu', 'tempeh', 'edamame'],
  fish: ['fish', 'salmon', 'tuna', 'rohu', 'hilsa', 'pomfret', 'sardine', 'mackerel'],
  shellfish: ['prawn', 'shrimp', 'crab', 'lobster', 'shellfish', 'oyster', 'squid'],
  sesame: ['sesame', 'tahini', 'til'],
  mustard: ['mustard', 'sarson'],
};

// What people write instead of the chip key. One word can mean several chips
// ("nuts"), and "dairy" is not literally in any food name.
const SYNONYMS = {
  peanut: ['peanuts'], groundnut: ['peanuts'], groundnuts: ['peanuts'],
  nut: ['peanuts', 'tree_nuts'], nuts: ['peanuts', 'tree_nuts'],
  'tree nut': ['tree_nuts'], 'tree nuts': ['tree_nuts'],
  dairy: ['milk'], lactose: ['milk'], 'cow milk': ['milk'], 'cows milk': ['milk'],
  eggs: ['egg'],
  gluten: ['wheat_gluten'], wheat: ['wheat_gluten'], 'wheat gluten': ['wheat_gluten'],
  soya: ['soy'], soybean: ['soy'], soybeans: ['soy'],
  seafood: ['fish', 'shellfish'], fishes: ['fish'],
  shrimp: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], crab: ['shellfish'],
  til: ['sesame'], 'sesame seed': ['sesame'], 'sesame seeds': ['sesame'],
  sarson: ['mustard'], 'mustard seed': ['mustard'], 'mustard seeds': ['mustard'],
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A whole word, optionally plural ("peanut" finds "peanuts").
const hasWord = (haystack, word) => new RegExp(`(^|[^a-z])${escape(word)}(s|es)?([^a-z]|$)`, 'i').test(haystack);

/** The allergen chip keys one allergy entry means ([] for an unknown word). */
export function chipKeysFor(entry) {
  const key = String(entry || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!key) return [];
  const chip = key.replace(/ /g, '_');
  if (KEYWORDS[chip]) return [chip];
  return SYNONYMS[key] || [];
}

function ingredientNames(food) {
  return (Array.isArray(food.ingredients) ? food.ingredients : [])
    .map((item) => (typeof item === 'string' ? item : item?.name))
    .filter(Boolean);
}

/**
 * The allergies (as the user entered them) a food may touch. Empty means
 * "nothing matched", not "safe".
 *
 * @param {{name?: string, aliases?: string[], searchText?: string, ingredients?: unknown, allergens?: string[]}} food
 * @param {string[]} allergies chip keys or the user's own words
 */
export function allergenWarningsFor(food, allergies) {
  if (!Array.isArray(allergies) || !allergies.length || !food) return [];
  const haystack = [food.name, ...(food.aliases || []), food.searchText, ...ingredientNames(food)]
    .filter(Boolean).join(' ').toLowerCase();
  const known = new Set([...(food.allergens || []), ...curatedAllergensFor(food.name)]);
  if (!haystack && !known.size) return [];
  const hits = [];
  for (const entry of allergies) {
    const raw = String(entry || '').trim();
    if (!raw) continue;
    const chips = chipKeysFor(raw);
    const words = chips.length
      ? chips.flatMap((chip) => KEYWORDS[chip])
      : [raw.toLowerCase().replace(/_/g, ' ')];
    if (chips.some((chip) => known.has(chip)) || words.some((word) => hasWord(haystack, word))) hits.push(raw);
  }
  return hits;
}
