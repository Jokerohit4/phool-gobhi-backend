import { recordRequestError } from '../utils/logger.js';
import * as workoutSessionService from '../services/workoutSessionService.js';
import { serializeDecimals } from '../utils/serializeDecimals.js';
import { isAnyFeatureEnabled } from '../middleware/requireFeatureFlag.js';
import { parseLimit, parseCursor } from '../utils/pagination.js';

const SESSIONS_DEFAULT_LIMIT = 30;
const SESSIONS_MAX_LIMIT = 100;

export const startSession = async (req, res) => {
  try {
    const { templateId, bookingId, gymId, attendedAt, clientRef } = req.body || {};
    const attendance = bookingId || gymId ? { bookingId: bookingId ? parseInt(bookingId) : null, gymId: gymId ? parseInt(gymId) : null, attendedAt } : undefined;
    // clientRef (FR-23) makes the create idempotent for the offline queue.
    // Length-capped because it is client-supplied and lands in a unique
    // index; the shape itself is the client's business (a UUID today).
    if (clientRef !== undefined && (typeof clientRef !== 'string' || clientRef.length < 8 || clientRef.length > 64)) {
      return res.status(400).json({ error: 'clientRef must be a string of 8-64 characters' });
    }
    const session = await workoutSessionService.startSessionService(
      req.userId,
      templateId ? parseInt(templateId) : null,
      attendance,
      clientRef,
    );
    res.status(201).json({ data: serializeDecimals(session) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listSessions = async (req, res) => {
  try {
    const limit = parseLimit(req.query?.limit, SESSIONS_DEFAULT_LIMIT, SESSIONS_MAX_LIMIT);
    const cursor = parseCursor(req.query?.cursor);
    const { items, meta } = await workoutSessionService.listSessionsPageService(req.userId, { limit, cursor });
    res.json({ data: serializeDecimals(items), meta });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTodaySession = async (req, res) => {
  try {
    const session = await workoutSessionService.getTodaySessionService(req.userId);
    res.json({ data: session ? serializeDecimals(session) : null });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getSessionDetail = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const session = await workoutSessionService.getSessionDetailService(sessionId, req.userId);
    res.json({ data: serializeDecimals(session) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateSet = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const setId = parseInt(req.params.setId);
    const set = await workoutSessionService.updateSetService(sessionId, setId, req.userId, req.body);
    res.json({ data: serializeDecimals(set) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const discardSession = async (req, res) => {
  const sessionId = Number(req.params.id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    return res.status(404).json({ error: 'Session not found' });
  }
  try {
    await workoutSessionService.discardSessionService(sessionId, req.userId);
    return res.status(204).send();
  } catch (err) {
    recordRequestError(err);
    return res.status(err.status || 500).json({ error: err.message || 'Server error' });
  }
};

export const addExerciseToSession = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const { exerciseId } = req.body || {};
    if (!exerciseId) return res.status(400).json({ error: 'exerciseId is required' });
    const sessionExercise = await workoutSessionService.addExerciseToSessionService(sessionId, req.userId, parseInt(exerciseId));
    res.status(201).json({ data: serializeDecimals(sessionExercise) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const addSetToExercise = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const sessionExerciseId = parseInt(req.params.sessionExerciseId);
    const set = await workoutSessionService.addSetToExerciseService(sessionId, sessionExerciseId, req.userId);
    res.status(201).json({ data: serializeDecimals(set) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const uploadSessionPhoto = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    if (!Number.isInteger(sessionId)) return res.status(404).json({ error: 'Session not found' });
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'photo is required', code: 'PHOTO_REQUIRED' });
    const { data, reward } = await workoutSessionService.uploadSessionPhotoService(
      sessionId,
      req.userId,
      { buffer: req.file.buffer, mimeType: req.file.mimetype },
    );
    res.json({ data: serializeDecimals(data), reward });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

const WORKOUT_TYPES = ['strength', 'cardio', 'hiit', 'yoga_mobility', 'full_body', 'rest'];

export const finishSession = async (req, res) => {
  try {
    const sessionId = parseInt(req.params.id);
    const { type, rpe } = req.body || {};
    if (type !== undefined && type !== null && !WORKOUT_TYPES.includes(type)) {
      return res.status(400).json({ error: `type must be one of: ${WORKOUT_TYPES.join(', ')}` });
    }
    let parsedRpe;
    if (rpe !== undefined && rpe !== null) {
      parsedRpe = parseInt(rpe);
      if (!Number.isInteger(parsedRpe) || parsedRpe < 1 || parsedRpe > 10) {
        return res.status(400).json({ error: 'rpe must be an integer between 1 and 10' });
      }
    }
    // activeSeconds/pausedSeconds are telemetry: invalid values are ignored by
    // the service rather than failing the finish.
    const { activeSeconds, pausedSeconds } = req.body || {};
    const session = await workoutSessionService.finishSessionService(sessionId, req.userId, { type, rpe: parsedRpe, activeSeconds, pausedSeconds });
    res.json({ data: serializeDecimals(session) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal — booking-service fires this on every verified check-in (see
// notifyHealthService.recordAttendanceForWorkout there). Checks its own flag
// rather than gating the whole route, same convention as challenge-service's
// recordAttendanceEventInternal: booking-service can start calling this
// immediately and it stays a harmless no-op until an admin turns workout
// tracking on.
//
// This creates a draft WORKOUT SESSION, so it moved from `healthMetrics` to the
// new `workoutTracking` flag on 2026-10-04. It keeps accepting either flag
// during the rollout (isAnyFeatureEnabled) because booking-service fans this
// out on every check-in from its own release schedule, which is independent of
// the health-service deploy — flipping the check to the new flag alone would
// have silently detached every check-in from the workout log until the backfill
// landed.
export const recordAttendanceForWorkoutInternal = async (req, res) => {
  try {
    const { userId, bookingId, gymId, attendedAt, attendanceMethod, idempotencyKey } = req.body || {};
    if (!userId || !gymId || !attendedAt || !idempotencyKey) {
      return res.status(400).json({ error: 'userId, gymId, attendedAt and idempotencyKey are required' });
    }
    if (!(await isAnyFeatureEnabled('workoutTracking', 'healthMetrics'))) {
      return res.json({ data: { attached: false } });
    }
    const session = await workoutSessionService.getOrCreateDraftForAttendanceService({ userId, bookingId, gymId, attendedAt, attendanceMethod });
    res.json({ data: { attached: true, sessionId: session.id } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};
