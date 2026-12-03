import { recordRequestError } from '../utils/logger.js';
import { loadChallengeAudience, loadChallengeAudienceCached } from '../services/challengeAudience.js';
import { errorBody } from '../utils/configConcurrency.js';
import * as coinLedgerService from '../services/coinLedgerService.js';
import * as onboardingRewardService from '../services/onboardingRewardService.js';
import * as erasureService from '../services/erasureService.js';
import * as exportService from '../services/exportService.js';
import * as streakService from '../services/streakService.js';
import * as coinCatalogService from '../services/coinCatalogService.js';
import * as coinEconomyConfigService from '../services/coinEconomyConfigService.js';
import * as challengeCatalogService from '../services/challengeCatalogService.js';
import * as challengeEnrollmentService from '../services/challengeEnrollmentService.js';
import * as adminChallengeService from '../services/adminChallengeService.js';
import { isFeatureEnabled } from '../middleware/requireFeatureFlag.js';
import * as pairedStreakService from '../services/pairedStreakService.js';
import * as workoutCreditService from '../services/workoutCreditService.js';
import * as sproutSpawnService from '../services/sproutSpawnService.js';

// The gateway forwards the customer app's location headers unchanged, and
// the app attaches them on every request (they back gym discovery the same
// way). They back the 20km challenge radius — see utils/location.js.
function parseLocation(req) {
  const userLat = parseFloat(req.headers['x-user-lat']);
  const userLng = parseFloat(req.headers['x-user-lng']);
  return {
    userLat: Number.isNaN(userLat) ? null : userLat,
    userLng: Number.isNaN(userLng) ? null : userLng,
  };
}

// ---- Customer-facing (requireAuth + requireFeatureFlag('streaksCoins')) ---

export const getMyStreak = async (req, res) => {
  try {
    const streak = await streakService.getStreakService(req.userId);
    res.json({ data: streak });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMyCoinWallet = async (req, res) => {
  try {
    const [balance, ledger] = await Promise.all([
      coinLedgerService.getCoinBalanceService(req.userId),
      coinLedgerService.getCoinLedgerService(req.userId),
    ]);
    res.json({ data: { ...balance, ledger } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Credits that were made but never celebrated in the app (a slow request, a
// closed app). The app shows them once on its next launch.
export const getUnrevealedRewards = async (req, res) => {
  try {
    res.json({ data: await coinLedgerService.getUnrevealedRewardsService(req.userId) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Marks credits as shown. Body {ids: [..]} marks those; no body marks all.
export const revealRewards = async (req, res) => {
  try {
    const ids = req.body?.ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 100 || !ids.every(Number.isInteger))) {
      return res.status(400).json({ error: 'ids must be an array of up to 100 integers' });
    }
    res.json({ data: await coinLedgerService.markRewardsRevealedService(req.userId, { ids }) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCoinCatalog = async (req, res) => {
  try {
    // userId (not just "is authenticated") lets a gym_trial item come back
    // with alreadyClaimedByUser correctly set for THIS user, not just the
    // shared monthly count.
    const items = await coinCatalogService.listActiveCatalogService(req.userId);
    res.json({ data: items });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// The customer redemption route (H-16, D-06) — POST /coins/redeem. Unlike
// getCoinCatalog above (read-only, safe to retry freely), this one spends a
// scarce resource, so Idempotency-Key is required rather than optional; see
// coinCatalogService.redeemCatalogItemByUserService for why.
// Onboarding reward ladder - see onboardingRewardService for the rules.
export const claimOnboardingReward = async (req, res) => {
  try {
    const result = await onboardingRewardService.claimOnboardingRewardService(req.userId, req.body?.step);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const redeemCoinCatalogItem = async (req, res) => {
  try {
    const { catalogItemKey } = req.body || {};
    const idempotencyKey = req.headers['idempotency-key'];
    if (!catalogItemKey) return res.status(400).json({ error: 'catalogItemKey is required' });
    if (!idempotencyKey) return res.status(400).json({ error: 'Idempotency-Key header is required' });

    const redemption = await coinCatalogService.redeemCatalogItemByUserService({
      userId: req.userId,
      catalogItemKey,
      idempotencyKey,
    });
    res.json({ data: redemption });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', code: err.code });
  }
};

export const getChallenges = async (req, res) => {
  try {
    const challenges = await challengeCatalogService.listActiveChallengesService({ userId: req.userId, audience: loadChallengeAudienceCached(req.userId), ...parseLocation(req) });
    res.json({ data: challenges });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getChallengeDetail = async (req, res) => {
  try {
    const detail = await challengeCatalogService.getChallengeDetailService(req.params.id, { userId: req.userId, audience: loadChallengeAudienceCached(req.userId), ...parseLocation(req) });
    res.json({ data: detail });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const enrollInChallenge = async (req, res) => {
  try {
    const enrollment = await challengeEnrollmentService.enrollService(req.userId, req.params.id, { ...parseLocation(req), audience: await loadChallengeAudience(req.userId) });
    res.status(201).json({ data: enrollment });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const leaveChallenge = async (req, res) => {
  try {
    const enrollment = await challengeEnrollmentService.leaveChallengeService(req.userId, req.params.id);
    res.json({ data: enrollment });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const optInPairedStreak = async (req, res) => {
  try {
    const { matchId } = req.body || {};
    if (!matchId) return res.status(400).json({ error: 'matchId is required' });
    const pairedStreak = await pairedStreakService.optInService(req.userId, matchId);
    res.status(201).json({ data: pairedStreak });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMyPairedStreaks = async (req, res) => {
  try {
    const pairedStreaks = await pairedStreakService.getMyPairedStreaksService(req.userId);
    res.json({ data: pairedStreaks });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const visitCheckpoint = async (req, res) => {
  try {
    const { code, lat, lng } = req.body || {};
    if (!code || typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'code, lat and lng are required' });
    }
    const enrollment = await challengeEnrollmentService.visitCheckpointService(req.userId, req.params.id, { code, lat, lng });
    res.json({ data: enrollment });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', code: err.code });
  }
};

// Wave 2 — wild Sprout spawns for a challenge's live map. `lat`/`lng` are
// optional (only used to anchor spawns for a gym-native challenge, which has
// no checkpoint spots of its own) — a city-quest challenge ignores them.
export const getNearbySprouts = async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const spawns = await sproutSpawnService.getNearbySproutsService(req.params.id, {
      lat: Number.isNaN(lat) ? undefined : lat,
      lng: Number.isNaN(lng) ? undefined : lng,
      userId: req.userId,
    });
    res.json({ data: spawns });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const catchSprout = async (req, res) => {
  try {
    const { lat, lng } = req.body || {};
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'lat and lng are required' });
    }
    const result = await sproutSpawnService.catchSproutService(
      req.userId, req.params.id, req.params.spawnId, { lat, lng },
    );
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', code: err.code });
  }
};

// ---- Admin (requireRole('gobhi')) --------------------------------------

export const listChallengeDefinitionsAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.listChallengeDefinitionsAdminService() });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createChallengeDefinitionAdmin = async (req, res) => {
  try {
    res.status(201).json({ data: await adminChallengeService.createChallengeDefinitionAdminService(req.body || {}) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listChallengesAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.listChallengesAdminService() });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createChallengeAdmin = async (req, res) => {
  try {
    res.status(201).json({ data: await adminChallengeService.createChallengeAdminService(req.body || {}) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateChallengeAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.updateChallengeAdminService(req.params.id, req.body || {}) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listCheckpointSpotsAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.listCheckpointSpotsAdminService(req.params.id) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createCheckpointSpotAdmin = async (req, res) => {
  try {
    res.status(201).json({ data: await adminChallengeService.createCheckpointSpotAdminService(req.params.id, req.body || {}) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listEnrollmentsAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.listEnrollmentsAdminService(req.params.id) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listSponsorsAdmin = async (req, res) => {
  try {
    res.json({ data: await adminChallengeService.listSponsorsAdminService() });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createSponsorAdmin = async (req, res) => {
  try {
    res.status(201).json({ data: await adminChallengeService.createSponsorAdminService(req.body || {}) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCoinEconomyConfigAdmin = async (req, res) => {
  try {
    const config = await coinEconomyConfigService.loadEconomyConfig();
    res.json({ data: config });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateCoinEconomyConfigAdmin = async (req, res) => {
  try {
    const updated = await coinEconomyConfigService.updateEconomyConfig(req.body || {}, req.userId);
    res.json({ data: updated });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json(errorBody(err));
  }
};

export const listCoinCatalogAdmin = async (req, res) => {
  try {
    const items = await coinCatalogService.listCatalogAdminService();
    res.json({ data: items });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createCoinCatalogItemAdmin = async (req, res) => {
  try {
    const item = await coinCatalogService.createCatalogItemAdminService(req.body || {});
    res.status(201).json({ data: item });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateCoinCatalogItemAdmin = async (req, res) => {
  try {
    const item = await coinCatalogService.updateCatalogItemAdminService(req.params.id, req.body || {});
    res.json({ data: item });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// ---- Internal (requireInternal) --------------------------------------

// Drives two independent concerns off one attendance signal — streak/coin
// recording (streaksCoins flag) and off-peak-challenge progress (challenges
// flag). Each is gated on its OWN flag rather than the route as a whole, so
// turning one off doesn't silently also disable the other.
// Read side of the same log. health-service asks "who attended since X"
// to build its unlogged feed (FR-03) and to pick log-nudge candidates
// (FR-08), rather than re-deriving attendance from booking-service and
// missing the self-check-in and member-checkin paths this table already
// unifies.
//
// Deliberately NOT flag-gated on streaksCoins. The rows only exist when
// that flag is on, so gating would be redundant, and a 403 here would make
// health-service's feed look empty rather than genuinely quiet - a
// difference worth keeping visible.
export const listAttendanceInternal = async (req, res) => {
  try {
    // Defaults to a trailing window (hours) for the existing callers
    // (health-service's fetchAttendance). booking-service's leaderboard
    // score passes an explicit `from` (ISO date or datetime) so it can ask
    // for up to a 90-day 'all' window without splitting it into 30-day
    // chunks — a `from` overrides `hours`.
    const hours = Math.min(Math.max(parseInt(req.query?.hours ?? '48', 10) || 48, 1), 720);
    const from = req.query?.from
      ? new Date(req.query.from)
      : new Date(Date.now() - hours * 60 * 60 * 1000);
    const userId = req.query?.userId ? parseInt(req.query.userId, 10) : undefined;
    const gymId = req.query?.gymId ? parseInt(req.query.gymId, 10) : undefined;
    const events = await streakService.listAttendanceSinceService(from, { userId, gymId });
    res.json({ data: events });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const recordAttendanceEventInternal = async (req, res) => {
  try {
    const { userId, bookingId, memberAttendanceId, gymId, attendedAt, source, idempotencyKey } = req.body || {};
    if (!userId || !gymId || !attendedAt || !source || !idempotencyKey) {
      return res.status(400).json({ error: 'userId, gymId, attendedAt, source and idempotencyKey are required' });
    }
    // Independent (non-partner) check-ins carry NEITHER id: the customer
    // tapped in at an unclaimed gym they happened to be at, so there is no
    // booking and no attendance-SaaS member row to point at. booking-service
    // identifies them by source 'independent_gym_geofence' with a caller-
    // derived `independent-<id>` idempotencyKey (see its recordAttendanceEvent
    // call right after IndependentCheckIn.create), so accept that source with
    // both ids null. Every other source still needs one of the two ids.
    const isIndependentCheckIn = source === 'independent_gym_geofence';
    if (!bookingId && !memberAttendanceId && !isIndependentCheckIn) {
      return res.status(400).json({ error: 'One of bookingId or memberAttendanceId is required' });
    }
    let result = { alreadyRecorded: true };
    if (await isFeatureEnabled('streaksCoins')) {
      result = await streakService.recordAttendanceEvent({ userId, bookingId, memberAttendanceId, gymId, attendedAt, source, idempotencyKey });
    }
    if (await isFeatureEnabled('challenges')) {
      await challengeEnrollmentService.advanceOffPeakChallengesService(userId, attendedAt);
    }
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const closeWeekInternal = async (req, res) => {
  try {
    // Defaults to closing "last week" so the cron can fire any day after a
    // week ends without needing to compute the exact boundary itself.
    const weekStart = req.body?.weekStart
      ? new Date(req.body.weekStart)
      : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const results = await streakService.closeWeek(weekStart);
    if (await isFeatureEnabled('buddyPairedStreaks')) {
      await pairedStreakService.advancePairedStreaksService(weekStart);
    }
    res.json({ data: results });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// auth-service: a user switched persona. Personal challenges need nothing
// here — they re-read the persona whenever progress is credited (see
// challengeCatalogService), so ones for the old persona simply stop moving.
// The streak needs the switch week marked as grace.
export const personaChangedInternal = async (req, res) => {
  try {
    const userId = Number(req.body?.userId);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'userId required' });
    await streakService.applyPersonaSwitchGrace(userId);
    res.status(204).end();
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const creditCoinsInternal = async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    const { amount, description, idempotencyKey } = req.body || {};
    if (!amount || !description) return res.status(400).json({ error: 'amount and description are required' });
    const balance = await coinLedgerService.creditCoinsService(userId, amount, description, idempotencyKey);
    res.json({ data: balance });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const debitCoinsInternal = async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    const { amount, description, idempotencyKey } = req.body || {};
    if (!amount || !description) return res.status(400).json({ error: 'amount and description are required' });
    const balance = await coinLedgerService.debitCoinsService(userId, amount, description, idempotencyKey);
    res.json({ data: balance });
  } catch (err) {
    recordRequestError(err);
    const insufficient = err.message === 'Insufficient coins';
    res.status(insufficient ? 409 : (err.status || 500)).json({ error: err.error || err.message || 'Server error' });
  }
};

// Called by wallet-service at subscription-purchase time when a customer
// chose a coin discount — debits coins and records the redemption in one
// step (see coinCatalogService for why there's no separate reservation
// phase). A 409 here (insufficient coins) is meant to abort the whole
// purchase in the caller, not be swallowed.
export const redeemCoinCatalogItemInternal = async (req, res) => {
  try {
    const { userId, catalogItemKey, idempotencyKey, metadata } = req.body || {};
    if (!userId || !catalogItemKey) return res.status(400).json({ error: 'userId and catalogItemKey are required' });
    const redemption = await coinCatalogService.redeemCatalogItemService({ userId, catalogItemKey, idempotencyKey, metadata });
    res.json({ data: redemption });
  } catch (err) {
    recordRequestError(err);
    const insufficient = err.message === 'Insufficient coins';
    res.status(insufficient ? 409 : (err.status || 500)).json({ error: err.error || err.message || 'Server error' });
  }
};

// Called by health-service, fire-and-forget, when a WorkoutSession finishes
// (see health-service's implementation plan, "Gamified layer" section).
// Always 200 — "not verified" and "not credited" are normal outcomes, not
// errors, so a caller that doesn't check the response body still behaves
// correctly (it just never gets told it was rewarded).
// booking-service reports every entrance and exit here. Not flag-gated: the
// presence record must stay right even while coins are switched off, so that
// turning them back on starts from the truth.
export const recordPresenceInternal = async (req, res) => {
  try {
    const { userId, gymId, state, method, at, date } = req.body || {};
    if (!userId || !gymId || !['in', 'out'].includes(state) || !method || !at || !date) {
      return res.status(400).json({ error: 'userId, gymId, state (in|out), method, at and date are required' });
    }
    const { applyPresence } = await import('../services/gymPresenceService.js');
    res.json({ data: await applyPresence({ userId, gymId, state, method, at, date }) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const creditWorkoutInternal = async (req, res) => {
  try {
    const { userId, sessionId, description, idempotencyKey, routinePolicy } = req.body || {};
    if (!userId || !sessionId || !idempotencyKey) {
      return res.status(400).json({ error: 'userId, sessionId and idempotencyKey are required' });
    }
    const result = await workoutCreditService.verifyAndCreditWorkout({ userId, sessionId, description, idempotencyKey, routinePolicy });
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Called by wallet-service if the subscription purchase failed after coins
// were already debited (e.g. lost the concurrent-duplicate-purchase race) —
// reverses the debit. Not flag-gated: a refund must always be reachable
// even if streaksCoins gets turned off mid-flight, so a debit is never
// permanently stranded.
export const refundCoinRedemptionInternal = async (req, res) => {
  try {
    const { idempotencyKey } = req.body || {};
    const redemption = await coinCatalogService.refundRedemptionService(req.params.redemptionId, idempotencyKey);
    res.json({ data: redemption });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// DPDPA erasure — called by auth-service's account-deletion orchestration.
// Not flag-gated, for the same reason the coin-refund route isn't: a user
// must always be able to have their data deleted, whatever phase is on.
export const eraseUserInternal = async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    if (!Number.isInteger(userId)) {
      return res.status(400).json({ error: 'A numeric userId is required' });
    }
    const result = await erasureService.eraseUserService(userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};


// ---- DPDPA access right (s.11) -------------------------------------------
// Internal only: auth-service authenticates the user and fans out to every
// service that holds their data, then assembles one document. Never exposed
// at the gateway, so there is no path where a userId in a URL could let one
// person read another's slice.
export const exportUserInternal = async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    if (!Number.isInteger(userId)) {
      return res.status(400).json({ error: 'A numeric userId is required' });
    }
    const data = await exportService.buildExportService(userId);
    res.json({ data });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};
