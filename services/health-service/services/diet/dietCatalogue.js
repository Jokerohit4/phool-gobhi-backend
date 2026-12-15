// The meal options behind the daily diet routine.
//
// Every item names a food in the starter catalogue (prisma/seed/foods.seed.js)
// and a quantity in grams, so an option's calories, carbohydrate, fibre,
// protein and free sugar are COMPUTED, never typed in. A test checks every
// food exists, has a known sugar value, and that each option stays inside
// limits for its slot.
//
// Written for people with diabetes or prediabetes (lower carbohydrate, high
// fibre, protein with every meal, little free sugar). Review status: clinician
// testing under way from 2026-12-15; anything they flag is fixed here and the
// routine version in dietRoutine.js is bumped. Nothing here names or advises a
// medicine.
//
// diet: 'veg' | 'egg' | 'non_veg'. A vegetarian sees veg only, an eggetarian
// veg + egg, a non-vegetarian everything.

export const SLOTS = [
  { key: 'early_morning', title: 'Early morning', time: 'On waking, 6:30 to 7:30 am', goal: 'Hydrate first. No fruit and no sugar on an empty stomach.' },
  { key: 'breakfast', title: 'Breakfast', time: 'Within 1 to 2 hours of waking', goal: 'Protein and fibre first, a modest portion of grains.' },
  { key: 'mid_morning', title: 'Mid-morning', time: 'About 10:30 to 11:30 am', goal: 'A small snack, only if you are hungry. Fruit always with nuts, seeds or curd.' },
  { key: 'lunch', title: 'Lunch', time: '1:00 to 2:00 pm', goal: 'Half the plate vegetables, a quarter protein, a quarter grains.' },
  { key: 'evening', title: 'Evening snack', time: '4:30 to 5:30 pm', goal: 'Protein and fibre, no biscuits, namkeen or sweet tea.' },
  { key: 'dinner', title: 'Dinner', time: 'By 8:00 pm, 2 to 3 hours before sleep', goal: 'The lightest main meal: vegetables and protein, one small grain portion.' },
];

// Foods that count as a fibre or protein partner for fruit.
export const FRUIT_PARTNERS = new Set([
  'Almonds', 'Walnuts', 'Peanuts', 'Cashews', 'Chia seeds', 'Flaxseed (alsi)', 'Pumpkin seeds (kharbuja)',
  'Sesame seeds (til)', 'Curd / dahi', 'Sprouts (moong/chana)', 'Paneer',
]);
export const FRUITS = new Set(['Apple', 'Guava', 'Papaya', 'Pomegranate', 'Orange', 'Kiwi', 'Pineapple', 'Watermelon', 'Jamun', 'Grapes', 'Banana', 'Mango', 'Chikoo (sapodilla)']);
export const DAIRY = new Set(['Curd / dahi', 'Chaas', 'Milk, toned', 'Paneer', 'Paneer bhurji', 'Palak paneer', 'Paneer tikka', 'Ghee', 'Butter', 'Kadhi', 'Cream']);

// Jain food avoids onion, garlic and root vegetables, and the masala dishes
// below are normally cooked with them, so they are left out for Jain users.
// Plain boiled dal, steamed idli, roti, curd, fruit, nuts, leafy and gourd
// vegetables are kept.
export const JAIN_EXCLUDED = new Set([
  'Onion', 'Carrot', 'Potato, boiled', 'Sweet potato, boiled', 'Mixed salad (cucumber, tomato, carrot)',
  'Besan chilla', 'Upma, cooked', 'Poha, cooked', 'Sambar', 'Chole', 'Rajma curry', 'Palak paneer', 'Paneer tikka',
  'Paneer bhurji', 'Bhindi masala', 'Mixed vegetable curry', 'Khichdi', 'Vegetable pulao', 'Dal tadka',
]);

const o = (id, slot, diet, name, items, note = '') => ({ id, slot, diet, name, items: items.map(([food, grams, label]) => ({ food, grams, label: label || null })), note });

export const OPTIONS = [
  // Early morning: nothing sweet, no fruit.
  o('em-lemon-water', 'early_morning', 'veg', 'Warm water with lemon, no sugar or honey', [['Water', 250], ['Lemon', 10, 'juice of half a lemon']]),
  o('em-green-tea', 'early_morning', 'veg', 'Unsweetened green tea', [['Green tea', 200, '1 cup']]),
  o('em-black-coffee', 'early_morning', 'veg', 'Black coffee or black tea, no sugar', [['Coffee, black', 150, '1 cup']]),
  o('em-soaked-almonds', 'early_morning', 'veg', 'Water and 5 soaked almonds', [['Water', 250], ['Almonds', 8, '5 almonds']]),

  // Breakfast
  o('bf-chilla', 'breakfast', 'veg', 'Besan chilla with salad and peanuts', [['Besan chilla', 150, '2 chillas'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl'], ['Peanuts', 10, 'a small handful']]),
  o('bf-oats', 'breakfast', 'veg', 'Oats porridge with milk, nuts and chia (no sugar)', [['Oats, rolled (dry)', 40, '4 tablespoons dry'], ['Milk, toned', 150, '1 small glass'], ['Almonds', 10, '6 almonds'], ['Chia seeds', 5, '1 teaspoon']]),
  o('bf-idli', 'breakfast', 'veg', 'Idli with sambar, peanuts and salad', [['Idli', 80, '2 small idli'], ['Sambar', 150, '1 bowl'], ['Peanuts', 15, 'a small handful'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),
  o('bf-upma', 'breakfast', 'veg', 'Vegetable upma with peanuts, curd and salad', [['Upma, cooked', 120, '1 small bowl'], ['Peanuts', 15, 'a small handful'], ['Curd / dahi', 100, '1 small bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('bf-poha', 'breakfast', 'veg', 'Poha with peanuts and sprouts', [['Poha, cooked', 110, '1 small bowl'], ['Peanuts', 15, 'a small handful'], ['Sprouts (moong/chana)', 100, '1 bowl']]),
  o('bf-khichdi', 'breakfast', 'veg', 'Light moong khichdi with curd and almonds', [['Khichdi', 180, '1 bowl'], ['Curd / dahi', 100, '1 small bowl'], ['Almonds', 10, '6 almonds']]),
  o('bf-bhurji-roti', 'breakfast', 'veg', 'Paneer bhurji with one multigrain roti', [['Paneer bhurji', 120, '1 bowl'], ['Multigrain roti', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),
  // Jain-friendly: no onion, garlic or root vegetables.
  o('bf-j-idli', 'breakfast', 'veg', 'Idli with plain moong dal, tomato and peanuts', [['Idli', 80, '2 small idli'], ['Moong dal, cooked', 100, '1 small bowl'], ['Tomato', 80, '1 tomato'], ['Peanuts', 15, 'a small handful']]),
  o('bf-j-roti-curd', 'breakfast', 'veg', 'One multigrain roti with curd, almonds and tomato', [['Multigrain roti', 50, '1 roti'], ['Curd / dahi', 150, '1 bowl'], ['Almonds', 10, '6 almonds'], ['Tomato', 80, '1 tomato']]),
  o('bf-omelette', 'breakfast', 'egg', 'Vegetable omelette with brown bread and salad', [['Omelette, cooked', 100, '2 eggs'], ['Bread, brown', 40, '1 slice'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('bf-boiled-egg', 'breakfast', 'egg', 'Boiled eggs with sprouts salad and almonds', [['Egg, whole (boiled)', 100, '2 eggs'], ['Sprouts (moong/chana)', 100, '1 bowl'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl'], ['Almonds', 8, '5 almonds']]),
  o('bf-egg-roti', 'breakfast', 'egg', 'Egg bhurji with one multigrain roti', [['Egg bhurji', 120, '2 eggs'], ['Multigrain roti', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),

  // Mid-morning
  o('mm-apple-almonds', 'mid_morning', 'veg', 'A small apple with almonds', [['Apple', 120, '1 small apple'], ['Almonds', 12, '8 almonds']]),
  o('mm-guava-peanuts', 'mid_morning', 'veg', 'Guava with a few peanuts', [['Guava', 100, '1 small guava'], ['Peanuts', 10, 'a small handful']]),
  o('mm-papaya-chia', 'mid_morning', 'veg', 'Papaya with chia seeds', [['Papaya', 150, '1 small bowl'], ['Chia seeds', 8, '2 teaspoons']]),
  o('mm-sprouts', 'mid_morning', 'veg', 'Sprouts with tomato and lemon', [['Sprouts (moong/chana)', 120, '1 bowl'], ['Tomato', 50, '1 small tomato'], ['Lemon', 5]]),
  o('mm-nuts', 'mid_morning', 'veg', 'A small handful of mixed nuts', [['Almonds', 10, '6 almonds'], ['Walnuts', 10, '3 walnut halves'], ['Pumpkin seeds (kharbuja)', 5, '1 teaspoon']]),
  o('mm-chaas-seeds', 'mid_morning', 'veg', 'Salted buttermilk with roasted seeds', [['Chaas', 200, '1 glass'], ['Pumpkin seeds (kharbuja)', 10, '2 teaspoons']]),
  o('mm-pomegranate-curd', 'mid_morning', 'veg', 'Pomegranate with curd', [['Curd / dahi', 100, '1 small bowl'], ['Pomegranate', 60, '3 tablespoons']]),
  o('mm-egg', 'mid_morning', 'egg', 'One boiled egg with cucumber and tomato', [['Egg, whole (boiled)', 50, '1 egg'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),

  // Lunch
  o('ln-roti-dal', 'lunch', 'veg', 'One roti, moong dal, bhindi, curd and salad', [['Roti / chapati', 40, '1 small roti'], ['Moong dal, cooked', 120, '1 small bowl'], ['Bhindi masala', 100, '1 small bowl'], ['Curd / dahi', 100, '1 small bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-chole', 'lunch', 'veg', 'Chole with one small multigrain roti, curd and salad', [['Chole', 120, '1 small bowl'], ['Multigrain roti', 40, '1 small roti'], ['Curd / dahi', 100, '1 small bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-rajma-rice', 'lunch', 'veg', 'Rajma with a small portion of rice, peanuts and salad', [['Rajma curry', 150, '1 bowl'], ['Rice, cooked (white)', 50, '3 tablespoons'], ['Peanuts', 10, 'a small handful'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-palak-paneer', 'lunch', 'veg', 'Palak paneer with one roti and salad', [['Palak paneer', 150, '1 bowl'], ['Roti / chapati', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-khichdi', 'lunch', 'veg', 'Vegetable khichdi with mixed vegetables, paneer and curd', [['Khichdi', 180, '1 bowl'], ['Mixed vegetable curry', 100, '1 small bowl'], ['Paneer', 40, '3 cubes'], ['Curd / dahi', 100, '1 small bowl']]),
  o('ln-sambar-rice', 'lunch', 'veg', 'Sambar with a little rice, beans, soya and sprouts', [['Rice, cooked (white)', 60, '3 to 4 tablespoons'], ['Sambar', 150, '1 bowl'], ['French beans', 100, '1 bowl'], ['Sprouts (moong/chana)', 50, '3 tablespoons'], ['Soya chunks, cooked', 60, '1 small bowl'], ['Peanuts', 15, 'a small handful']]),
  o('ln-soya', 'lunch', 'veg', 'Soya chunk curry with one roti, vegetables and curd', [['Soya chunks, cooked', 100, '1 bowl'], ['Mixed vegetable curry', 100, '1 small bowl'], ['Roti / chapati', 50, '1 roti'], ['Curd / dahi', 100, '1 small bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-toor-lauki', 'lunch', 'veg', 'Toor dal, lauki sabzi, one small roti and peanuts', [['Toor dal, cooked', 130, '1 small bowl'], ['Roti / chapati', 40, '1 small roti'], ['Bottle gourd (lauki)', 150, '1 bowl'], ['Peanuts', 15, 'a small handful'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-j-dal-lauki', 'lunch', 'veg', 'Moong dal, lauki sabzi, one roti and curd', [['Roti / chapati', 40, '1 small roti'], ['Moong dal, cooked', 120, '1 small bowl'], ['Bottle gourd (lauki)', 150, '1 bowl'], ['Curd / dahi', 100, '1 small bowl'], ['Tomato', 80, '1 tomato'], ['Peanuts', 15, 'a small handful']]),
  o('ln-j-paneer-gourd', 'lunch', 'veg', 'Paneer with lauki, one roti and cabbage salad', [['Paneer', 80, '6 cubes'], ['Bottle gourd (lauki)', 150, '1 bowl'], ['Roti / chapati', 50, '1 roti'], ['Cabbage', 100, '1 bowl'], ['Tomato', 60, '1 small tomato']]),
  o('ln-j-rajma-rice', 'lunch', 'veg', 'Plain rajma with a little rice, cabbage and curd', [['Rajma, cooked', 150, '1 bowl'], ['Rice, cooked (white)', 40, '2 to 3 tablespoons'], ['Cabbage', 100, '1 bowl'], ['Curd / dahi', 100, '1 small bowl'], ['Peanuts', 10, 'a small handful']]),
  o('ln-j-soya-cauli', 'lunch', 'veg', 'Soya chunks with cauliflower, one roti and curd', [['Soya chunks, cooked', 100, '1 bowl'], ['Cauliflower', 120, '1 bowl'], ['Roti / chapati', 50, '1 roti'], ['Curd / dahi', 100, '1 small bowl'], ['Tomato', 60, '1 small tomato'], ['Almonds', 10, '6 almonds']]),
  o('ln-egg-curry', 'lunch', 'egg', 'Egg curry with one roti and salad', [['Egg curry', 150, '2 eggs with gravy'], ['Roti / chapati', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl'], ['Cabbage', 100, '1 bowl']]),
  o('ln-chicken-curry', 'lunch', 'non_veg', 'Chicken curry with one roti and salad', [['Chicken curry, home style', 150, '1 bowl'], ['Roti / chapati', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl'], ['Moong dal, cooked', 80, '1 small bowl']]),
  o('ln-fish-rice', 'lunch', 'non_veg', 'Fish curry with a small portion of rice, dal and beans', [['Fish curry', 150, '1 bowl'], ['Rice, cooked (white)', 80, '4 to 5 tablespoons'], ['Moong dal, cooked', 100, '1 small bowl'], ['French beans', 100, '1 bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ln-tikka', 'lunch', 'non_veg', 'Chicken tikka with dal, one roti and salad', [['Chicken tikka, cooked', 120, '4 to 5 pieces'], ['Moong dal, cooked', 100, '1 small bowl'], ['Roti / chapati', 50, '1 roti'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),

  // Evening snack
  o('ev-chana', 'evening', 'veg', 'Boiled chana with onion and tomato, and unsweetened tea', [['Chana, cooked', 60, '3 to 4 tablespoons'], ['Mixed salad (cucumber, tomato, carrot)', 50, '1 small bowl'], ['Chai, black', 150, '1 cup, no sugar']]),
  o('ev-sprouts-chaat', 'evening', 'veg', 'Sprouts chaat with lemon', [['Sprouts (moong/chana)', 120, '1 bowl'], ['Tomato', 50, '1 small tomato'], ['Onion', 30, 'a few slices'], ['Lemon', 5]]),
  o('ev-paneer', 'evening', 'veg', 'Paneer cubes with cucumber and tomato', [['Paneer', 60, '5 to 6 cubes'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('ev-curd-flax', 'evening', 'veg', 'Curd with roasted flaxseed', [['Curd / dahi', 150, '1 bowl'], ['Flaxseed (alsi)', 8, '2 teaspoons']]),
  o('ev-popcorn', 'evening', 'veg', 'Plain popcorn with green tea', [['Popcorn, plain', 25, '2 handfuls, no butter'], ['Green tea', 200, '1 cup']]),
  o('ev-peanut-butter', 'evening', 'veg', 'Cucumber and carrot sticks with peanut butter', [['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl'], ['Peanut butter', 15, '1 tablespoon']]),
  o('ev-j-paneer', 'evening', 'veg', 'Paneer cubes with tomato and cabbage', [['Paneer', 60, '5 to 6 cubes'], ['Tomato', 80, '1 tomato'], ['Cabbage', 50, '1 small bowl']]),
  o('ev-j-chana', 'evening', 'veg', 'Boiled chana with tomato and lemon', [['Chana, cooked', 60, '3 to 4 tablespoons'], ['Tomato', 60, '1 small tomato'], ['Lemon', 5]]),
  o('ev-egg', 'evening', 'egg', 'Boiled egg with salad and green tea', [['Egg, whole (boiled)', 55, '1 egg'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl'], ['Green tea', 200, '1 cup']]),
  o('ev-tikka', 'evening', 'non_veg', 'Chicken tikka with salad', [['Chicken tikka, cooked', 80, '3 pieces'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),

  // Dinner
  o('dn-roti-sabzi', 'dinner', 'veg', 'One small roti, mixed vegetables, moong dal and peanuts', [['Roti / chapati', 40, '1 small roti'], ['Mixed vegetable curry', 120, '1 small bowl'], ['Moong dal, cooked', 100, '1 small bowl'], ['Peanuts', 15, 'a small handful']]),
  o('dn-dal-paneer', 'dinner', 'veg', 'Moong dal with paneer and sautéed broccoli', [['Moong dal, cooked', 250, '1 large bowl'], ['Paneer', 50, '4 cubes'], ['Broccoli, cooked', 100, '1 bowl']]),
  o('dn-paneer-tikka', 'dinner', 'veg', 'Paneer tikka with sautéed vegetables and one roti', [['Paneer tikka', 100, '4 to 5 pieces'], ['Capsicum', 80, '1 small'], ['Broccoli, cooked', 100, '1 bowl'], ['Roti / chapati', 50, '1 roti']]),
  o('dn-sprouts-stirfry', 'dinner', 'veg', 'Sprouts and vegetable stir-fry with soya and one small roti', [['Sprouts (moong/chana)', 100, '1 bowl'], ['Cabbage', 100, '1 bowl'], ['Carrot', 40, '1 small'], ['Roti / chapati', 40, '1 small roti'], ['Soya chunks, cooked', 60, '1 small bowl'], ['Peanuts', 15, 'a small handful']]),
  o('dn-pulao-soya', 'dinner', 'veg', 'Vegetable pulao with soya chunks and salad', [['Vegetable pulao', 130, '1 small bowl'], ['Soya chunks, cooked', 80, '1 small bowl'], ['Peanuts', 10, 'a small handful'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('dn-jowar', 'dinner', 'veg', 'Jowar roti with toor dal, lauki and paneer', [['Jowar roti', 40, '1 small roti'], ['Toor dal, cooked', 100, '1 small bowl'], ['Bottle gourd (lauki)', 150, '1 bowl'], ['Paneer', 60, '4 to 5 cubes'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),
  o('dn-j-roti-dal', 'dinner', 'veg', 'One roti, toor dal, lauki and cabbage with peanuts', [['Roti / chapati', 40, '1 small roti'], ['Toor dal, cooked', 110, '1 small bowl'], ['Bottle gourd (lauki)', 150, '1 bowl'], ['Cabbage', 80, '1 small bowl'], ['Peanuts', 15, 'a small handful']]),
  o('dn-j-paneer-veg', 'dinner', 'veg', 'Paneer with broccoli and capsicum, and one roti', [['Paneer', 80, '6 cubes'], ['Broccoli, cooked', 100, '1 bowl'], ['Capsicum', 80, '1 small'], ['Roti / chapati', 40, '1 small roti']]),
  o('dn-egg-bhurji', 'dinner', 'egg', 'Egg bhurji with one roti and palak', [['Egg bhurji', 120, '2 eggs'], ['Roti / chapati', 40, '1 small roti'], ['Palak / spinach', 100, '1 bowl'], ['Mixed salad (cucumber, tomato, carrot)', 80, '1 small bowl']]),
  o('dn-chicken-veg', 'dinner', 'non_veg', 'Grilled chicken with sautéed vegetables and one roti', [['Chicken breast, cooked', 120, '1 medium piece'], ['Broccoli, cooked', 100, '1 bowl'], ['French beans', 100, '1 bowl'], ['Roti / chapati', 40, '1 small roti']]),
  o('dn-fish', 'dinner', 'non_veg', 'Fish curry with vegetables and one roti', [['Fish curry', 150, '1 bowl'], ['Roti / chapati', 50, '1 roti'], ['Cabbage', 100, '1 bowl'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl']]),
  o('dn-chicken-curry', 'dinner', 'non_veg', 'Chicken curry with one roti and salad', [['Chicken curry, home style', 130, '1 bowl'], ['Roti / chapati', 40, '1 small roti'], ['Mixed salad (cucumber, tomato, carrot)', 100, '1 bowl'], ['Bottle gourd (lauki)', 100, '1 bowl']]),
];
