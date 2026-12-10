// "Heads up, this may contain something you told us you are allergic to."
//
// Allergies are collected in the health profile and the ledger setup. The
// schema promises they are used "only to WARN on search results — never to
// filter, never to constrain a target", and until now nothing did: the answer
// was stored and never shown. This is that warning.
//
// It is a name-based heuristic and says so. It reads the food's name, aliases
// and search text, not a verified ingredient list, and the client words it as
// "may contain". A missing warning is therefore never a guarantee of safety,
// and the foods are never hidden: an allergy list that silently removed foods
// would make the log lie.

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

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (haystack, word) => new RegExp(`(^|[^a-z])${escape(word)}([^a-z]|$)`, 'i').test(haystack);

/**
 * The allergies (as the user entered them) a food may touch. Empty means
 * "nothing matched", not "safe".
 *
 * @param {{name?: string, aliases?: string[], searchText?: string}} food
 * @param {string[]} allergies chip keys or the user's own words
 */
export function allergenWarningsFor(food, allergies) {
  if (!Array.isArray(allergies) || !allergies.length || !food) return [];
  const haystack = [food.name, ...(food.aliases || []), food.searchText]
    .filter(Boolean).join(' ').toLowerCase();
  if (!haystack) return [];
  const hits = [];
  for (const entry of allergies) {
    const raw = String(entry || '').trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    const words = KEYWORDS[key] || [key.replace(/_/g, ' ')];
    if (words.some((word) => hasWord(haystack, word))) hits.push(raw);
  }
  return hits;
}
