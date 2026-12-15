// Allergens the starter foods carry, beyond what their NAME gives away.
//
// allergenWarnings.js reads a food's name, so "Paneer" is found but "Poha"
// (usually cooked with peanuts), "Khichdi" (ghee) or "Sambar" (mustard seed)
// are not. This table fills that in for the dishes in the starter catalogue.
// Keys are the allergen chips (COMMON_ALLERGENS in healthProfile.js).
//
// These describe the usual home or street recipe, not a product
// label, and recipes vary. They are written to over-warn rather than
// under-warn. Sign-off confirmed by the product owner on 2026-12-15. Any new
// entry needs a fresh review: set the status back to
// 'pending_nutritionist_review' until it has one. (The diet catalogue itself,
// dietCatalogue.js, is a separate review and is still provisional.)
export const FOOD_ALLERGENS_REVIEW_STATUS = 'approved_2026-12-15';

export const FOOD_ALLERGENS = {
  'Poha, cooked': ['peanuts', 'mustard'],
  'Upma, cooked': ['mustard', 'tree_nuts'],
  'Oats, rolled (dry)': ['wheat_gluten'],
  'Sambar': ['mustard'],
  'Khichdi': ['milk'],
  'Dal tadka': ['milk', 'mustard'],
  'Dal makhani': ['milk'],
  'Vegetable biryani': ['milk'],
  'Vegetable pulao': ['milk'],
  'Jeera rice': ['milk'],
  'Fried rice, vegetable': ['soy', 'sesame'],
  'Chicken tikka, cooked': ['milk'],
  'Chicken biryani': ['milk'],
  'Chicken 65': ['egg', 'wheat_gluten'],
  'Chicken burger': ['wheat_gluten', 'egg'],
  'Egg burger': ['wheat_gluten'],
  'Aloo burger': ['wheat_gluten'],
  'Fish curry': ['mustard'],
  'Thepla': ['wheat_gluten', 'sesame'],
  'Vermicelli, cooked': ['wheat_gluten'],
  'Appam': [],
  'Pasta, cooked': ['wheat_gluten', 'egg'],
  'Momos, vegetable, steamed': ['wheat_gluten', 'soy'],
  'Momos, vegetable, fried': ['wheat_gluten', 'soy'],
  'Samosa': ['wheat_gluten'],
  'Kachori': ['wheat_gluten'],
  'Spring roll, veg': ['wheat_gluten', 'soy'],
  'Maggi / instant noodles, cooked': ['wheat_gluten', 'soy'],
  'Vada pav': ['wheat_gluten'],
  'Sandwich, vegetable': ['wheat_gluten', 'milk'],
  'Pav bhaji': ['wheat_gluten', 'milk'],
  'Aloo tikki': ['wheat_gluten'],
  'Biscuit, packaged': ['wheat_gluten', 'milk'],
  'Gulab jamun': ['milk', 'wheat_gluten'],
  'Jalebi': ['wheat_gluten'],
  'Kulfi': ['milk', 'tree_nuts'],
  'Sheera / sooji halwa': ['milk', 'wheat_gluten'],
  'Dark chocolate': ['milk', 'soy'],
  'Cold coffee': ['milk'],
  'Namkeen / mixed savoury': ['peanuts'],
  'Bhel puri': ['peanuts'],
  'Mayonnaise, eggless': ['soy'],
  'Besan chilla': [],
};

export function curatedAllergensFor(name) {
  return FOOD_ALLERGENS[name] || [];
}
