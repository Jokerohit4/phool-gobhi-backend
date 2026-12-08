import prisma from '../db/prisma.js';
import { COUNTED_WORKOUT_WHERE, isoDayIST } from '../utils/sessionDay.js';
import { buildHba1cComparison } from '../utils/hba1cComparison.js';

// Day 0 vs follow-up HbA1c, with the meal and workout days logged in between.
// Returns { comparison: null } when the person has no saved HbA1c yet.
export async function getHba1cComparisonService(userId, { now = new Date() } = {}) {
  const today = isoDayIST(now);
  const readings = await prisma.biometricEntry.findMany({
    where: { userId, metric: 'hba1c', localDate: { lte: today } },
    orderBy: { localDate: 'asc' },
    select: { localDate: true, value: true },
  });
  if (!readings.length) return { comparison: null };
  const from = readings[0].localDate;
  const [meals, workouts] = await Promise.all([
    prisma.foodLog.findMany({
      where: { userId, localDate: { gte: from, lte: today } },
      distinct: ['localDate'], select: { localDate: true },
    }),
    prisma.workoutSession.findMany({
      where: { userId, localDate: { gte: from, lte: today }, OR: [COUNTED_WORKOUT_WHERE, { attendedAt: { not: null } }] },
      distinct: ['localDate'], select: { localDate: true },
    }),
  ]);
  return {
    comparison: buildHba1cComparison({
      readings,
      mealDays: meals.map((row) => row.localDate),
      workoutDays: workouts.map((row) => row.localDate),
      today,
    }),
  };
}
