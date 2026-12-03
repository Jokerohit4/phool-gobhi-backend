import { recordRequestError } from '../utils/logger.js';
import * as progressService from '../services/progressService.js';

export const getProgressSummary = async (req, res) => {
  try {
    const summary = await progressService.getProgressSummaryService(req.userId, req.query.range);
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMuscleReadiness = async (req, res) => {
  try {
    const readiness = await progressService.getMuscleReadinessService(req.userId);
    res.json({ data: readiness });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMorningSummary = async (req, res, next) => {
  try {
    res.json({ data: await progressService.getMorningSummary(req.userId) });
  } catch (err) {
    next(err);
  }
};

export const saveMorningEnergy = async (req, res, next) => {
  try {
    await progressService.saveMorningEnergy(req.userId, req.body?.energy);
    res.json({ data: await progressService.getMorningSummary(req.userId) });
  } catch (err) {
    next(err);
  }
};

export const getTrainingMorningSummary = async (req, res, next) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) return res.sendStatus(400);
    const summary = await progressService.getMorningSummary(userId, { trainingOnly: true });
    res.json({ data: summary && {
      score: summary.score,
      verdict: summary.verdict,
      targetMuscles: summary.targetMuscles,
    } });
  } catch (err) {
    next(err);
  }
};
