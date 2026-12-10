// Writes reviewed free-sugar values into the shared food catalogue.
//
//   node prisma/seed/apply-sugar-review.js <filled-in sugar-review.csv>            dry run
//   node prisma/seed/apply-sugar-review.js <filled-in sugar-review.csv> --apply    writes
//
// Only fills a MISSING value on a shared, unverified row, and records the
// reviewer's source on the row. It never overwrites a sugar value that already
// has one (INDB's, a label scan), never touches a verified row (sign-off is
// signoff.js) or a user's own food, and refuses any row that fails the rules in
// indb/sugarReview.js. Past food logs keep the nutrients they were logged with.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { reviewDecisions } from './indb/sugarReview.js';

const file = process.argv[2];
if (!file) { console.error('Usage: node prisma/seed/apply-sugar-review.js <sugar-review.csv> [--apply]'); process.exit(1); }
const apply = process.argv.includes('--apply');
const prisma = new PrismaClient();
try {
  const foods = await prisma.foodItem.findMany({
    where: { createdByUserId: null }, select: { id: true, name: true, carbsG: true, sugarG: true, verified: true, reviewNote: true },
  });
  const byName = new Map(foods.map((f) => [f.name.toLowerCase(), f]));
  const { accepted, rejected } = reviewDecisions(readFileSync(file, 'utf8'),
    new Map(foods.map((f) => [f.name.toLowerCase(), Number(f.carbsG)])));
  const counts = { written: 0, alreadyHasValue: 0, verifiedSkipped: 0, notFound: 0 };
  for (const d of accepted) {
    const food = byName.get(d.name.toLowerCase());
    if (!food) { counts.notFound += 1; rejected.push({ name: d.name, why: 'no such shared food' }); continue; }
    if (food.verified) { counts.verifiedSkipped += 1; continue; }
    if (food.sugarG != null) { counts.alreadyHasValue += 1; continue; }
    counts.written += 1;
    if (apply) {
      await prisma.foodItem.update({ where: { id: food.id }, data: {
        sugarG: d.value,
        reviewNote: [food.reviewNote, `Free sugar ${d.value} g/100 g set on review: ${d.source}.`].filter(Boolean).join(' '),
      } });
    }
  }
  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry run (add --apply to write)', ...counts, rejected }, null, 2));
} finally {
  await prisma.$disconnect();
}
