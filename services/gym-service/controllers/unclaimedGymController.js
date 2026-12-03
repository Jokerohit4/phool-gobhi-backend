import { recordRequestError } from '../utils/logger.js';
import * as unclaimedGymService from '../services/unclaimedGymService.js';

// POST /unclaimed — "I train here". Resolves a Google Places id into either an
// existing partner gym (in which case the app should use the normal booking
// flow) or an UnclaimedGym row the customer can GPS-check-in against.
export const resolvePlace = async (req, res) => {
  try {
    const { placeId, sessiontoken } = req.body || {};
    const result = await unclaimedGymService.resolvePlaceService(
      placeId,
      req.userId,
      sessiontoken
    );
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

// POST /unclaimed/manual — "Can't find your gym? Add it". Body: { name, lat,
// lng } where lat/lng are the phone's position right now. Same response shape
// as POST /unclaimed so the app's resolution handling is shared.
export const addManualGym = async (req, res) => {
  try {
    const { name, lat, lng } = req.body || {};
    const result = await unclaimedGymService.addManualGymService(
      { name, lat: Number(lat), lng: Number(lng) },
      req.userId
    );
    res.status(201).json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

// Internal: booking-service needs the coordinates to run its geofence check.
export const getUnclaimedGymInternal = async (req, res) => {
  try {
    const gym = await unclaimedGymService.getUnclaimedGymService(parseInt(req.params.id));
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

// GET /unclaimed/:id — the caller's saved non-partner gym (name + coordinates),
// so the app can show check-in only when they are near it.
export const getUnclaimedGymMine = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid gym id' });
    const gym = await unclaimedGymService.getMyUnclaimedGymService(id, req.userId);
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

// Admin (gobhi): the partner-acquisition list — gyms our own users have told
// us they already train at. This is the point of the whole feature beyond the
// customer-facing half.
export const listUnclaimedGymsAdmin = async (req, res) => {
  try {
    const gyms = await unclaimedGymService.listUnclaimedGymsService({
      claimStatus: req.query.claimStatus,
    });
    res.json({ data: gyms });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};

export const updateClaimStatusAdmin = async (req, res) => {
  try {
    const { claimStatus, claimedGymId } = req.body || {};
    const gym = await unclaimedGymService.updateClaimStatusService(
      parseInt(req.params.id),
      { claimStatus, claimedGymId }
    );
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', ...(err.code ? { code: err.code } : {}) });
  }
};
