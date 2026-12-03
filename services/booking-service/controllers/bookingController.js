import { recordRequestError } from '../utils/logger.js';
import * as bookingService from '../services/bookingService.js';
import * as globalLeaderboardService from '../services/globalLeaderboardService.js';
import * as exportService from '../services/exportService.js';
import * as checkinDaysService from '../services/checkinDaysService.js';
import { parseLimit, parseCursor } from '../utils/pagination.js';
import { errorBody } from '../utils/configConcurrency.js';
import * as membership from '../services/membershipService.js';

const MY_BOOKINGS_DEFAULT_LIMIT = 50;
const MY_BOOKINGS_MAX_LIMIT = 100;

export const createBooking = async (req, res) => {
  try {
    // classId (optional): a recurring-class booking — date/startTime/endTime
    // are still required for a plain-slot booking, but for a class booking
    // only gymId/date/classId matter (the class's own schedule governs
    // startTime/endTime; see bookingService.createBooking).
    const { gymId, date, startTime, endTime, classId } = req.body;
    const booking = await bookingService.createBooking(req.userId, { gymId, date, startTime, endTime, classId });
    res.status(201).json({ data: booking });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      ...(err.code === 'CLEARANCE_REQUIRED' ? { code: err.code } : {}),
    });
  }
};

function membershipHandler(handle) {
  return async (req, res) => {
    try {
      res.json({ data: await handle(req) });
    } catch (err) {
      recordRequestError(err);
      res.status(err.status || 500).json(errorBody(err));
    }
  };
}

export const createGymEntitlement = membershipHandler(req => membership.createGymEntitlement(req.body ?? {}));
export const cancelGymEntitlement = membershipHandler(req => membership.cancelGymEntitlement(req.body?.orderRef));
export const grantGymAddon = membershipHandler(req => membership.grantGymAddon(req.body ?? {}));
export const getMembershipPayoutConfig = membershipHandler(async () => {
  const [config, overrides] = await Promise.all([
    membership.getMembershipPayoutConfig(),
    membership.listGymMembershipPayouts(),
  ]);
  return { ...config, overrides };
});
export const updateMembershipPayoutConfig = membershipHandler(req =>
  membership.updateMembershipPayoutConfig(req.body?.payoutPaise, req.userId, req.body?.expectedUpdatedAt));
export const listGymMembershipPayouts = membershipHandler(() => membership.listGymMembershipPayouts());
export const updateGymMembershipPayout = membershipHandler(req =>
  membership.updateGymMembershipPayout(Number(req.params.gymId), req.body?.payoutPaise, req.userId, req.body?.expectedUpdatedAt));
export const deleteGymMembershipPayout = membershipHandler(req =>
  membership.deleteGymMembershipPayout(Number(req.params.gymId), req.body?.expectedUpdatedAt));

export const getMyEntitlement = membershipHandler(async req => {
  const result = await membership.getCustomerEntitlement(req.userId);
  if (result.clearanceRequired) {
    result.clearanceRequired = await bookingService.membershipClearanceRequired(req.userId);
  }
  return result;
});

export const getInternalEntitlement = membershipHandler(req => {
  const customerId = Number(req.params.userId);
  if (!Number.isInteger(customerId) || customerId <= 0 || customerId > 2147483647) {
    throw { status: 400, error: 'Invalid customer id' };
  }
  return membership.getCustomerEntitlement(customerId);
});

export const reverseCheckinPayout = membershipHandler(req => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw { status: 400, error: 'Invalid booking id' };
  return bookingService.reverseCheckinPayout(id);
});

export const getMyBookings = async (req, res) => {
  try {
    const limit = parseLimit(req.query?.limit, MY_BOOKINGS_DEFAULT_LIMIT, MY_BOOKINGS_MAX_LIMIT);
    const cursor = parseCursor(req.query?.cursor);
    const { items, meta } = await bookingService.getCustomerBookingsPage(req.userId, { limit, cursor });
    res.json({ data: items, meta });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMyAttendanceSummary = async (req, res) => {
  try {
    const summary = await bookingService.getCustomerAttendanceSummary(req.userId);
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getVisitedGyms = async (req, res) => {
  try {
    const version = req.query?.version ?? '1';
    if (version !== '1' && version !== '2') {
      return res.status(400).json({ error: 'Unsupported visited-gyms version' });
    }
    const visitedGyms = await bookingService.getVisitedGyms(req.userId, { version: Number(version) });
    res.json({ data: visitedGyms });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCancellationPolicy = async (req, res) => {
  try {
    const policy = await bookingService.getCancellationPolicy();
    res.json({ data: policy });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateCancellationPolicy = async (req, res) => {
  try {
    const { tiers, expectedUpdatedAt } = req.body || {};
    const policy = await bookingService.updateCancellationPolicy(tiers, req.userId, expectedUpdatedAt);
    res.json({ data: policy });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json(errorBody(err));
  }
};

export const getSlotCounts = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const { date } = req.query;
    const counts = await bookingService.getSlotCounts(gymId, date);
    res.json({ data: counts });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal batch variant: ?from=YYYY-MM-DD&to=YYYY-MM-DD -> { [date]: { [startTime]: n } }.
export const getSlotCountsRange = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const { from, to } = req.query;
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    if (!isoDate.test(String(from || '')) || !isoDate.test(String(to || ''))) {
      return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    }
    const counts = await bookingService.getSlotCountsRange(gymId, from, to);
    res.json({ data: counts });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal service-to-service: gym-service computes class-occurrence
// availability across upcoming dates (?dates=2026-08-10,2026-08-17,...).
export const getClassCounts = async (req, res) => {
  try {
    const classId = parseInt(req.params.classId);
    const dates = String(req.query.dates || '').split(',').map(d => d.trim()).filter(Boolean);
    const counts = await bookingService.getClassCounts(classId, dates);
    res.json({ data: counts });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getBookingCountForGym = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const count = await bookingService.getBookingCountForGym(gymId);
    res.json({ data: { count } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCompletedVisitCountForSubscription = async (req, res) => {
  try {
    const subscriptionId = parseInt(req.params.id);
    const count = await bookingService.getCompletedVisitCountForSubscription(subscriptionId);
    res.json({ data: { count } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCustomerIdsWithCompletedBooking = async (req, res) => {
  try {
    const customerIds = Array.isArray(req.body?.customerIds)
      ? req.body.customerIds.map(Number).filter(Number.isFinite)
      : [];
    if (!customerIds.length) return res.json({ data: [] });
    const active = await bookingService.getCustomerIdsWithCompletedBooking(customerIds);
    res.json({ data: active });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getLastVisitDateForSubscription = async (req, res) => {
  try {
    const subscriptionId = parseInt(req.params.id);
    const lastVisitDate = await bookingService.getLastVisitDateForSubscription(subscriptionId);
    res.json({ data: { lastVisitDate } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Coach-journey B3 — internal service-to-service:
//
//   GET /internal/users/:id/checkin-days?from=YYYY-MM-DD  (health-service's
//   journey — the distinct union of Booking.attendedAt, MemberAttendance.date
//   and IndependentCheckIn.date as IST calendar days, optionally from a day
//   onwards)
//
// The response is the contract's bare { days } shape, like auth-service's B1
// device endpoints — not wrapped in { data } (the consumer is another
// service, and the contract spells the JSON out literally).
export const getCheckinDaysInternal = async (req, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (!Number.isInteger(userId)) {
      return res.status(400).json({ error: 'A numeric user id is required' });
    }
    const from = typeof req.query.from === 'string' && req.query.from.length ? req.query.from : null;
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      return res.status(400).json({ error: 'from must be a YYYY-MM-DD date' });
    }
    const days = await checkinDaysService.getDays(userId, from);
    res.json({ days });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Coach-journey B3 — internal, called by gym-service when an unclaimed gym is
// claimed: which customers ever checked in there (IndependentCheckIn rows),
// so auth-service can prompt them toward the real gym. Bare { customerIds }
// per the contract; gym-service's hook accepts this shape.
export const getUnclaimedGymCustomersInternal = async (req, res) => {
  try {
    const unclaimedGymId = parseInt(req.params.id);
    if (!Number.isInteger(unclaimedGymId)) {
      return res.status(400).json({ error: 'A numeric unclaimed gym id is required' });
    }
    const customerIds = await bookingService.getUnclaimedGymCustomerIds(unclaimedGymId);
    res.json({ customerIds });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Coach-journey B3 — gobhi-only companion to the unclaimed-gym claim queue:
// how many distinct customers have ever checked in at this unclaimed gym.
// Returns { count: null } under 5 people — a count of 1-4 is effectively a
// list of who they are, so small numbers stay unsaid.
export const getUnclaimedGymPeopleCount = async (req, res) => {
  try {
    const unclaimedGymId = parseInt(req.params.id);
    if (!Number.isInteger(unclaimedGymId)) {
      return res.status(400).json({ error: 'A numeric unclaimed gym id is required' });
    }
    const count = await bookingService.getUnclaimedGymPeopleCount(unclaimedGymId);
    res.json({ count });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymBookings = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const bookings = await bookingService.getGymBookings(gymId, req.userId);
    res.json({ data: bookings });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymSalesSummary = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const summary = await bookingService.getGymSalesSummary(gymId, req.userId);
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymAttendanceSummary = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const summary = await bookingService.getGymAttendanceSummary(gymId, req.userId);
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getAdminAttendanceSummary = async (req, res) => {
  try {
    const gymId = req.query.gymId ? parseInt(req.query.gymId) : undefined;
    const summary = await bookingService.getAdminAttendanceSummary(gymId);
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getAdminAttendanceByGym = async (req, res) => {
  try {
    const rows = await bookingService.getAdminAttendanceByGym(req.query.period);
    res.json({ data: rows });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Admin (gobhi) bookings/presence explorer for one gym — no bookings list
// existed in admin at all before this; mirrors getGymBookings' partner
// version (name+photo, no phone), just without the ownership check.
export const getGymBookingsAdmin = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const bookings = await bookingService.getGymBookingsAdmin(gymId);
    res.json({ data: bookings });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymLiveOccupancy = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getGymLiveOccupancy(gymId, req.userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getAdminLiveOccupancy = async (req, res) => {
  try {
    const gymId = req.query.gymId ? parseInt(req.query.gymId) : undefined;
    const result = await bookingService.getAdminLiveOccupancy(gymId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymLivePresence = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getGymLivePresence(gymId, req.userId);
    // A live view must never be served from a cache.
    res.set('Cache-Control', 'no-store');
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymAttendanceHeatmap = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getGymAttendanceHeatmap(gymId, req.userId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getAdminAttendanceHeatmap = async (req, res) => {
  try {
    const gymId = req.query.gymId ? parseInt(req.query.gymId) : undefined;
    const result = await bookingService.getAdminAttendanceHeatmap(gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMemberActivityForGym = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getMemberActivityForGym(gymId, req.userId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMemberActivityAdmin = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getMemberActivityAdmin(gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// ---- Trainer attendance + training-session linking (role='trainer') --------

export const trainerCheckIn = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const { lat, lng } = req.body ?? {};
    const result = await bookingService.trainerCheckIn(req.userId, gymId, Number(lat), Number(lng));
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMyTrainerAttendance = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getMyTrainerAttendance(req.userId, gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTodaysTrainableBookings = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getTodaysTrainableBookings(gymId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const logTrainingSession = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const bookingId = parseInt(req.body?.bookingId);
    const result = await bookingService.logTrainingSession(req.userId, gymId, bookingId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMyTrainingSessions = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getMyTrainingSessions(req.userId, gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTrainersOverviewForGym = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getTrainersOverviewForGym(gymId, req.userId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTrainersOverviewAdmin = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getTrainersOverviewAdmin(gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTrainerSessionsForPartner = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const trainerId = parseInt(req.params.trainerId);
    const result = await bookingService.getTrainerSessionsForPartner(trainerId, gymId, req.userId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTrainerSessionsAdmin = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const trainerId = parseInt(req.params.trainerId);
    const result = await bookingService.getTrainerSessionsAdmin(trainerId, gymId, req.query.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getTopPerformingGyms = async (req, res) => {
  try {
    const result = await bookingService.getTopPerformingGyms(req.query.days, req.query.limit);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getPublicAttendanceStats = async (req, res) => {
  try {
    const stats = await bookingService.getPublicAttendanceStats();
    res.json({ data: stats });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

const CANCELLATION_REASONS = ['not_this_time', 'injury', 'work', 'travel', 'other'];
const NEXT_VISIT_INTENTS = ['today', 'this_week', 'this_month', 'unsure'];

export const cancelBooking = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    // FR-14 — both optional. An invalid value is rejected rather than
    // silently dropped, since a client sending garbage here is a bug worth
    // surfacing; omitting them entirely is the normal "skipped" path.
    const { cancellationReason, nextVisitIntent } = req.body || {};
    if (cancellationReason !== undefined && cancellationReason !== null
        && !CANCELLATION_REASONS.includes(cancellationReason)) {
      return res.status(400).json({ error: `cancellationReason must be one of: ${CANCELLATION_REASONS.join(', ')}` });
    }
    if (nextVisitIntent !== undefined && nextVisitIntent !== null
        && !NEXT_VISIT_INTENTS.includes(nextVisitIntent)) {
      return res.status(400).json({ error: `nextVisitIntent must be one of: ${NEXT_VISIT_INTENTS.join(', ')}` });
    }
    const booking = await bookingService.cancelBooking(bookingId, req.userId, {
      cancellationReason,
      nextVisitIntent,
    });
    res.json({ data: booking });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const requestCheckIn = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const { lat, lng } = req.body;
    const result = await bookingService.requestCheckIn(bookingId, req.userId, lat, lng);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const completeBooking = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const gymId = parseInt(req.query.gymId || req.body.gymId);
    if (isNaN(gymId)) return res.status(400).json({ error: 'gymId is required' });
    const { override, overrideReason } = req.body || {};
    const booking = await bookingService.completeBooking(bookingId, gymId, req.userId, {
      override: !!override,
      overrideReason,
    });
    res.json({ data: booking });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// The gym cancels a customer's session - always a full refund. Body: { gymId, reason? }.
export const cancelBookingByGym = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const gymId = parseInt(req.query.gymId || req.body?.gymId);
    if (isNaN(gymId)) return res.status(400).json({ error: 'gymId is required' });
    const booking = await bookingService.cancelBookingByGym(bookingId, gymId, req.userId, {
      reason: req.body?.reason,
    });
    res.json({ data: booking });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const verifyAttendance = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const gymId = parseInt(req.body.gymId);
    if (isNaN(gymId)) return res.status(400).json({ error: 'gymId is required' });
    const { qrToken, confirmSlotShift } = req.body;
    const result = await bookingService.verifyAttendance(bookingId, gymId, req.userId, { qrToken, confirmSlotShift: !!confirmSlotShift });
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', code: err.code, confirmation: err.confirmation });
  }
};

export const getMyAttendanceWarnings = async (req, res) => {
  try {
    const result = await bookingService.getMyAttendanceWarnings(req.userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getMemberVisitPatterns = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const customerId = parseInt(req.params.customerId);
    if (!Number.isInteger(gymId) || gymId <= 0 || !Number.isInteger(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'A valid gym and member are required' });
    }
    const data = await bookingService.getMemberVisitPatterns(gymId, customerId, req.userId, req.query.days);
    res.json({ data });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const entranceCheckIn = async (req, res) => {
  try {
    const { resolveEntranceCheckIn } = await import('../services/entranceCheckInService.js');
    const presence = await import('../services/presenceService.js');
    const { getTrainingMorningSummary } = await import('../utils/notifyHealthService.js');
    const result = await resolveEntranceCheckIn({
      gymId: Number(req.params.gymId), customerId: req.userId,
      lat: req.body?.lat, lng: req.body?.lng, confirmEarly: req.body?.confirmEarly === true,
      join: req.body?.join === true, checkout: req.body?.checkout === true,
    }, { ...bookingService, openPresence: presence.openPresence, checkOutByScan: presence.checkOutByScan, recordPresence: presence.recordPresence, getTrainingMorningSummary });
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    // `booking` accompanies UPCOMING_BOOKING: the guest's soonest booking, so the
    // client can say when it is.
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error', code: err.code, confirmation: err.confirmation, booking: err.booking });
  }
};

export const selfCheckIn = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const { lat, lng, confirmEarly } = req.body;
    const result = await bookingService.selfCheckIn(gymId, req.userId, lat, lng, !!confirmEarly);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      code: err.code,
      confirmation: err.confirmation,
    });
  }
};

// Check in at a gym we have no partnership with. :unclaimedGymId is a
// gym-service UnclaimedGym id, never a Gym id — the path segment is named for
// that so a future reader can't mistake the two.
export const independentCheckIn = async (req, res) => {
  try {
    const unclaimedGymId = parseInt(req.params.unclaimedGymId);
    const { lat, lng } = req.body || {};
    const result = await bookingService.independentCheckIn(
      req.userId,
      unclaimedGymId,
      Number(lat),
      Number(lng)
    );
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      code: err.code,
    });
  }
};

export const myIndependentCheckIns = async (req, res) => {
  try {
    const rows = await bookingService.listIndependentCheckIns(req.userId);
    res.json({ data: rows });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const confirmBooking = async (req, res) => {
  try {
    const bookingId = parseInt(req.params.id);
    const gymId = parseInt(req.query.gymId || req.body.gymId);
    if (isNaN(gymId)) return res.status(400).json({ error: 'gymId is required' });
    const booking = await bookingService.confirmBooking(bookingId, gymId, req.userId);
    res.json({ data: booking });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// ─── Attendance-SaaS: booking-free member check-in ────────────────────
export const memberCheckIn = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const { lat, lng } = req.body;
    const result = await bookingService.memberCheckIn(gymId, req.userId, lat, lng);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      code: err.code,
    });
  }
};

export const getMemberAttendance = async (req, res) => {
  try {
    const records = await bookingService.getMemberAttendance(req.userId);
    res.json({ data: records });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Mirror of memberCheckIn — records when a linked member leaves for the day.
// No lat/lng (check-out is meaningful from anywhere), no geofence. Errors are
// surfaced with their code (NOT_LINKED_GYM / NOT_CHECKED_IN) so the client
// can distinguish "wrong gym" from "wasn't ever checked in today".
export const memberCheckOut = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    // A non-numeric id would otherwise sail through as NaN and surface a
    // misleading NOT_LINKED_GYM ("not your linked gym") for what is really a
    // malformed request — reject it up front.
    if (!Number.isInteger(gymId)) {
      return res.status(400).json({ error: 'Invalid gym id', code: 'INVALID_GYM_ID' });
    }
    const result = await bookingService.memberCheckOut(gymId, req.userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      code: err.code,
    });
  }
};

export const getGymLeaderboard = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const result = await bookingService.getGymLeaderboard(gymId, req.query.window, req.userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};


export const getGlobalLeaderboard = async (req, res) => {
  try {
    const result = await globalLeaderboardService.getGlobalLeaderboard(req.query.window, req.userId);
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

// Daily 9am IST partner briefing fan-out. Called by Cloud Scheduler via
// POST /internal/daily-briefing (x-internal-key); never gateway-reachable.
export const sendDailyBriefing = async (req, res) => {
  try {
    const result = await bookingService.sendDailyBriefings();
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Hourly sweep completing verified sessions whose slot is over. Called by
// .github/workflows/auto-complete-sessions.yml via POST /internal/auto-complete
// (x-internal-key); never gateway-reachable.
export const autoCompleteSessions = async (req, res) => {
  try {
    // The hourly settlement sweep: finish verified sessions, then retry any
    // cancellation refund or partner payout that is owed but was never credited.
    const result = await bookingService.autoCompleteEndedSessions();
    const refunds = await bookingService.retryOwedRefunds();
    const payouts = await bookingService.retryOwedPayouts();
    res.json({ data: { ...result, refunds, payouts } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Hourly "your session starts soon" push. Called by
// .github/workflows/send-session-reminders.yml via POST /internal/session-reminders.
export const sendSessionReminders = async (req, res) => {
  try {
    const result = await bookingService.sendSessionReminders();
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};
