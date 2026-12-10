// Builds sugar-review.csv: for every starter food that INDB does not already
// cover, a SUGGESTED bucket and the closest INDB recipes with their free-sugar
// values, for a nutritionist to decide. Writes nothing to the database and
// changes no catalogue value.
//
//   node prisma/seed/indb/sugar-review.mjs
//
// Buckets (a suggestion, not a decision):
//   whole_food      unprocessed or single-ingredient food with no added sugar;
//                   free sugar is zero by the WHO definition. Intrinsic sugars
//                   (fruit, milk, vegetables) are NOT free sugars.
//   needs_value     a food that is sweetened or may be (sweets, drinks, spreads,
//                   bread, sauces, mixed street food). Needs a sourced number.
import { readFileSync, writeFileSync } from 'node:fs';
import { FOODS } from '../foods.seed.js';

const dir = new URL('./', import.meta.url);
const indb = JSON.parse(readFileSync(new URL('indb.seed.json', dir), 'utf8')).foods;
const matches = JSON.parse(readFileSync(new URL('seed-matches.json', dir), 'utf8'));
delete matches._comment;
const covered = new Set(Object.values(matches).map((n) => n.toLowerCase()));

const NEEDS = /\b(sugar|honey|jam|jalebi|ice cream|juice|chocolate|biscuit|sheera|halwa|cold coffee|coffee, with milk|tea with milk|whey|coconut water|peanut butter|bread|bun|mayonnaise|maggi|noodles|pani puri|vada pav|sandwich|burger|momos|kachori|namkeen|chaat|spring roll|fried rice|cream|kadhi|rajma chawal|aloo tikki|pakoda|idli, pan-fried)\b/i;
const STOP = new Set(['cooked', 'boiled', 'with', 'and', 'the', 'raw', 'dry', 'veg', 'vegetable', 'standard', 'recipe']);
const tokens = (s) => new Set(String(s).toLowerCase().replace(/\([^)]*\)/g, ' ').split(/[^a-z]+/).filter((t) => t.length > 2 && !STOP.has(t)));

function candidates(name) {
  const t = tokens(name);
  if (!t.size) return [];
  return indb.map((f) => {
    const u = tokens(f.name);
    const hit = [...t].filter((x) => u.has(x)).length;
    return { f, score: hit / Math.max(t.size, u.size) };
  }).filter((c) => c.score >= 0.4).sort((a, b) => b.score - a.score).slice(0, 3);
}

const rows = [['starter_food', 'suggested_bucket', 'candidate_1', 'candidate_2', 'candidate_3', 'nutritionist_decision', 'free_sugar_g_per_100g', 'source']];
let whole = 0; let needs = 0;
for (const food of FOODS.filter((f) => !covered.has(f.name.toLowerCase()))) {
  const bucket = NEEDS.test(food.name) ? 'needs_value' : 'whole_food';
  if (bucket === 'whole_food') whole += 1; else needs += 1;
  const c = candidates(food.name).map(({ f }) => `${f.code} ${f.name.replace(/,/g, ';')} = ${f.sugarG}g`);
  rows.push([`"${food.name.replace(/"/g, '""')}"`, bucket, ...[0, 1, 2].map((i) => `"${c[i] || ''}"`), '', '', '']);
}
writeFileSync(new URL('sugar-review.csv', dir), rows.map((r) => r.join(',')).join('\n') + '\n', 'utf8');
console.log(JSON.stringify({ starterFoods: FOODS.length, coveredByIndb: covered.size, reviewed: whole + needs, whole_food: whole, needs_value: needs }));
