import { recordRequestError } from '../utils/logger.js';
import * as glucoseService from '../services/glucoseService.js';

function fail(res, err) {
  recordRequestError(err);
  res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
}

export const ingestReadings = async (req, res) => {
  try {
    const result = await glucoseService.ingestReadingsService(req.userId, req.body?.readings);
    res.status(201).json({ data: result });
  } catch (err) {
    fail(res, err);
  }
};

export const getSummary = async (req, res) => {
  try {
    const raw = req.query?.days;
    const days = raw === undefined ? glucoseService.DEFAULT_SUMMARY_DAYS : Number(raw);
    res.json({ data: await glucoseService.glucoseSummaryService(req.userId, days) });
  } catch (err) {
    fail(res, err);
  }
};

export const listReadings = async (req, res) => {
  try {
    const { from, to, days, source } = req.query || {};
    res.json({ data: await glucoseService.listGlucoseReadingsService(req.userId, { from, to, days, source }) });
  } catch (err) {
    fail(res, err);
  }
};

export const deleteReadings = async (req, res) => {
  try {
    res.json({ data: await glucoseService.deleteGlucoseReadingsService(req.userId) });
  } catch (err) {
    fail(res, err);
  }
};
