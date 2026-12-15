// The lifestyle guide: plain-language, detailed instructions that sit beside
// the daily diet routine, written for adults with diabetes or prediabetes and
// for general wellness. Review status: clinician testing under way from
// 2026-12-15; anything they flag is fixed here and the version is bumped. It
// never names or advises a medicine, and it always points back to the user's
// own doctor.

export const LIFESTYLE_GUIDE_VERSION = 'v1';

export const LIFESTYLE_GUIDE = [
  {
    id: 'eating-rhythm',
    title: 'When and how much to eat',
    summary: 'Regular meals, sensible portions and a good order of eating keep blood sugar steadier through the day.',
    points: [
      'Eat at roughly the same times each day: breakfast within 1 to 2 hours of waking, lunch around 1 to 2 pm, an evening snack, and dinner by 8 pm, 2 to 3 hours before sleep.',
      'Do not skip meals to "save" calories. Long gaps tend to cause overeating at the next meal.',
      'Use the plate method for lunch and dinner: half the plate vegetables or salad, a quarter protein (dal, paneer, egg, fish, chicken, soya), and a quarter grains (roti, rice, millet).',
      'Eat in this order when you can: salad and vegetables first, then protein, then the roti or rice last. Many people find their sugar rises less this way.',
      'Eat slowly. Put the spoon down between bites and stop when you are about 80% full.',
      'Keep grain portions modest: about 1 to 2 rotis or a small katori (about 100 g) of cooked rice per meal, not both together.',
      'Use little oil: about 4 to 5 teaspoons (20 to 25 g) of oil and ghee per person per day is a good ceiling. Prefer steaming, grilling, roasting or pressure cooking.',
      'Keep salt modest. Taste your food before adding more and avoid extra salt at the table.',
    ],
  },
  {
    id: 'food-choices',
    title: 'Choosing better foods',
    summary: 'Pick foods that keep you full and release sugar slowly, and keep added sugar low.',
    points: [
      'Choose whole grains and millets (whole wheat, jowar, bajra, ragi, oats) over white rice, maida and white bread.',
      'Eat dal, sprouts, chana, rajma, soya, paneer, eggs, fish or chicken with every meal. Protein keeps you full and slows the rise in sugar.',
      'Fill up on non-starchy vegetables: leafy greens, lauki, tori, bhindi, cauliflower, cabbage, beans, tomato, cucumber.',
      'Added sugar is the one to cut hardest: sugar, jaggery, honey, mithai, packaged juice, soft drinks, biscuits, cakes and sweet chai. The app shows a daily added-sugar limit for you; try to stay under it.',
      'Fruit is allowed. Have one portion at a time, eat the whole fruit rather than juice, and have it with something that has fibre or protein: nuts, seeds, curd or sprouts. A portion is roughly a small apple, a small guava, or a small bowl of papaya.',
      'Do not have fruit on an empty stomach. Have it after a meal or as part of a snack with nuts or curd, not as the very first thing in the morning.',
      'Dried fruit such as dates and raisins is very concentrated in sugar. Treat it as a sweet, not as a healthy snack.',
      'Read the label on packaged food: check the sugar and the first three ingredients. If sugar, glucose syrup or maida come first, put it back.',
      'Fried snacks, namkeen, bakery items and packaged chips are high in fat and salt. Keep them rare.',
    ],
  },
  {
    id: 'movement',
    title: 'Move every day',
    summary: 'Regular movement helps your body use sugar and is as important as what you eat.',
    points: [
      'Aim for at least 150 minutes a week of brisk activity (about 30 minutes, 5 days a week). Brisk means you can talk but not sing.',
      'Take a 10 to 15 minute walk after lunch and dinner. This is one of the simplest ways to lower the rise in sugar after a meal.',
      'Do strength training 2 to 3 days a week: bodyweight squats, push-ups against a wall or floor, resistance bands, weights or gym machines. Muscle uses sugar even at rest.',
      'Do not sit for long. Stand up and move for 3 minutes every 30 to 60 minutes.',
      'Build up gradually if you are new to exercise: start with 10 minutes and add 5 minutes each week.',
      'Warm up for 5 minutes, cool down for 5, drink water, and wear proper footwear. Check your feet after exercise for blisters or cuts.',
      'If you have heart problems, high blood pressure, joint or eye problems, or feel chest pain, dizziness or breathlessness, stop and speak to your doctor before continuing.',
    ],
  },
  {
    id: 'sleep-stress',
    title: 'Sleep and stress',
    summary: 'Poor sleep and constant stress raise sugar and hunger. Treat them as part of the routine.',
    points: [
      'Sleep 7 to 8 hours a night. Go to bed and wake at about the same time every day, including weekends.',
      'Finish dinner 2 to 3 hours before bed and keep the last hour screen-free: dim the lights and put the phone away.',
      'Keep tea and coffee to the morning and early afternoon, and have them without sugar.',
      'Keep the bedroom dark, cool and quiet. If you snore loudly, wake unrefreshed or feel sleepy by day, mention it to your doctor.',
      'Build in 5 to 10 minutes of calm each day: slow breathing (in for 4 counts, out for 6), a short walk, prayer, stretching or music.',
      'Notice stress eating. When you want a snack without being hungry, drink water, wait 10 minutes and walk before deciding.',
    ],
  },
  {
    id: 'hydration',
    title: 'Water and drinks',
    summary: 'Water first. Most other drinks are where hidden sugar sneaks in.',
    points: [
      'Drink water through the day, about 8 to 10 glasses unless your doctor has asked you to limit fluids. Pale yellow urine is a good sign.',
      'Start the day with a glass of water, and keep a bottle in sight.',
      'Good drinks: water, nimbu pani with no sugar, unsweetened green or black tea or coffee, plain or salted buttermilk (chaas).',
      'Avoid soft drinks, packaged juices, energy drinks, sweet lassi, sherbet and chai with sugar. Fruit juice has the sugar of several fruits without the fibre.',
      'Coconut water has natural sugar. Have it only occasionally and count it in your day.',
      'Milk is fine in moderation: 1 to 2 small glasses of toned milk, with no added sugar.',
    ],
  },
  {
    id: 'alcohol-tobacco',
    title: 'Alcohol and tobacco',
    summary: 'The safest amount of both is none, and quitting tobacco is one of the best things you can do.',
    points: [
      'Tobacco in any form (cigarettes, bidis, chewing tobacco, vaping) damages blood vessels and raises the risk of heart disease, which is already higher with high blood sugar. If you use it, set a quit date and ask your doctor or a quitline for support.',
      'Alcohol adds empty calories, raises blood pressure and can push sugar up or down. No amount is risk-free. If you choose to drink, keep it occasional and in small amounts.',
      'Never drink on an empty stomach, and have it with food. Avoid sweet mixers and sugary cocktails.',
      'If you take any medicine, ask your doctor whether alcohol is safe for you before you drink.',
    ],
  },
  {
    id: 'tracking',
    title: 'Track and review',
    summary: 'What you measure, you manage. A few simple records go a long way.',
    points: [
      'Log your meals in the app each day. It takes under a minute per meal and shows you where the sugar and carbohydrate come from.',
      'Weigh yourself once a week, at the same time of day, and note it. Do not weigh daily.',
      'If your doctor has asked you to check blood sugar at home, follow their schedule and write the readings down with the time and what you ate.',
      'Keep your lab reports together and get checked as often as your doctor advises (many people with diabetes or prediabetes are re-tested about every 3 months).',
      'Use the weekly summary to pick one thing to improve next week, not five.',
    ],
  },
  {
    id: 'see-a-doctor',
    title: 'When to see a doctor',
    summary: 'This routine is general guidance. Your doctor makes the decisions about your health and your medicines.',
    points: [
      'Do not start, stop or change any medicine because of this routine. Always follow your own doctor.',
      'Tell your doctor before making big changes to your diet or exercise, especially if you take medicines, are pregnant, are older, or have kidney, heart, liver or eye conditions.',
      'See a doctor soon if you notice very frequent urination, unusual thirst, unexplained weight loss, blurred vision, wounds that do not heal, tingling or numbness in the hands or feet, or constant tiredness.',
      'Get urgent medical help for chest pain, severe breathlessness, fainting, confusion, extreme weakness, a very fast heartbeat, or if you are persistently vomiting.',
      'If you feel shaky, sweaty, very hungry or faint, follow the plan your doctor has given you for low sugar and get help if it does not settle.',
      'This app does not diagnose conditions. It cannot replace a medical check-up.',
    ],
  },
];
