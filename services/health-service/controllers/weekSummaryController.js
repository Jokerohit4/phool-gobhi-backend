import { recordRequestError } from '../utils/logger.js';
import prisma from '../db/prisma.js';
import { getWeekSummary } from '../services/weekSummaryService.js';
export async function weekSummary(req, res) {
  try {
    return res.json({ data: await getWeekSummary(prisma, { userId: req.userId, week: req.query.week }) });
  } catch (err) {
    recordRequestError(err);
    return res.status(err.status ?? 500).json({ error: err.status ? err.error ?? err.message : 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
}
