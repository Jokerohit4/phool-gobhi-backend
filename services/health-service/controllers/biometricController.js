import { recordRequestError } from '../utils/logger.js';
import * as biometricService from '../services/biometricService.js';
import { serializeDecimals } from '../utils/serializeDecimals.js';
import prisma from '../db/prisma.js';
import { recordRoutineCheckIn } from '../services/routineJourneyService.js';
import { istDay } from '../services/routineRewardPolicy.js';

const METRICS = Object.keys(biometricService.METRIC_UNITS);
const SOURCES = ['manual', 'healthkit', 'health_connect'];

// Delegates to the service so the edge and the service agree on one rule.
// A second, looser copy of this check here is how the two drift apart.
function badDate(value) {
  return biometricService.validateLocalDate(value) !== null;
}

// Accepts either a single {metric, value} or {entries: [...]} — the Fitness+
// "Track body" flow sends one, the Health+ "Add today's numbers" quick-add
// sends several in one round trip.
export const upsertEntries = async (req, res) => {
  try {
    const { metric, value, localDate, source, unit, entries } = req.body || {};
    if (badDate(localDate)) return res.status(400).json({ error: biometricService.validateLocalDate(localDate) });
    if (source !== undefined && !SOURCES.includes(source)) {
      return res.status(400).json({ error: `source must be one of: ${SOURCES.join(', ')}` });
    }

    const list = Array.isArray(entries) && entries.length > 0
      ? entries
      : (metric !== undefined ? [{ metric, value, localDate, source, unit }] : []);
    if (list.length === 0) {
      return res.status(400).json({ error: 'Provide a metric + value, or a non-empty entries array' });
    }

    for (const entry of list) {
      if (!METRICS.includes(entry.metric)) {
        return res.status(400).json({ error: `metric must be one of: ${METRICS.join(', ')}` });
      }
      if (badDate(entry.localDate)) {
        return res.status(400).json({ error: biometricService.validateLocalDate(entry.localDate) });
      }
      if (entry.source !== undefined && !SOURCES.includes(entry.source)) {
        return res.status(400).json({ error: `source must be one of: ${SOURCES.join(', ')}` });
      }
      const problem = biometricService.validateMetricValue(entry.metric, entry.value);
      if (problem) return res.status(400).json({ error: problem });
      // Unit is checked after the value, so a client that sent both gets told
      // about the number first if both are wrong.
      const unitProblem = biometricService.validateUnit(entry.metric, entry.unit);
      if (unitProblem) return res.status(400).json({ error: unitProblem });
    }

    const saved = await biometricService.upsertManyService(req.userId, list, { localDate, source });
    // Only a number the person typed today earns the coin: steps are measured,
    // and a wearable sync (healthkit / health_connect) must never pay out.
    const today = istDay();
    const typedToday = list.some((entry) =>
      entry.metric !== 'steps' &&
      (entry.source ?? source ?? 'manual') === 'manual' &&
      (entry.localDate ?? localDate ?? today) === today);
    const reward = typedToday
      ? await recordRoutineCheckIn(prisma, { userId: req.userId, kind: 'sleep', localDate: today })
      : { coinsAwarded: 0, pending: false };
    res.status(201).json({ data: serializeDecimals(saved), reward });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listEntries = async (req, res) => {
  try {
    const { metric, from, to } = req.query || {};
    if (metric !== undefined && !METRICS.includes(metric)) {
      return res.status(400).json({ error: `metric must be one of: ${METRICS.join(', ')}` });
    }
    if (badDate(from) || badDate(to)) {
      return res.status(400).json({ error: 'from/to must be YYYY-MM-DD' });
    }
    const entries = await biometricService.listEntriesService(req.userId, { metric, from, to });
    res.json({ data: serializeDecimals(entries) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getLatest = async (req, res) => {
  try {
    const latest = await biometricService.latestByMetricService(req.userId);
    res.json({ data: serializeDecimals(latest) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteEntry = async (req, res) => {
  try {
    const { metric, localDate } = req.params;
    if (!METRICS.includes(metric)) {
      return res.status(400).json({ error: `metric must be one of: ${METRICS.join(', ')}` });
    }
    if (badDate(localDate)) return res.status(400).json({ error: biometricService.validateLocalDate(localDate) });
    await biometricService.deleteEntryService(req.userId, metric, localDate);
    res.json({ data: { deleted: true } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};
