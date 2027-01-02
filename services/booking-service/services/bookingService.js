import { logFailure, warnFailure } from '../utils/logger.js';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import axios from 'axios';
import '../utils/axiosDefaults.js';
import { notifyPartner, sendPartnerPush } from '../utils/notifyPartner.js';
import { notifyCustomer } from '../utils/notifyCustomer.js';
import { track } from '../utils/analytics.js';
import { isSlotInPastOrTooSoon, hoursUntilSlot, isSessionActiveNow, isBeforeSessionWindow, isSessionEnded, sessionEndedBefore, msUntilSlot, formatSlotTime, shiftedSlotForNow, todayDateStringIST, getDayOfWeek, IST_OFFSET_MS } from '../utils/slotTiming.js';
import { clusterSameTimeVisits } from '../utils/visitClustering.js';
import { summarizeVisitPatterns } from '../utils/visitPatterns.js';
import { shapeUpcomingBooking } from '../utils/upcomingBooking.js';
import { googleIdTokenHeader } from '../utils/googleIdToken.js';
import { writeSingleton, parseExpectedUpdatedAt } from '../utils/configConcurrency.js';
import { signQrToken, verifyQrToken } from '../utils/qrToken.js';
import { recordAttendanceEvent } from '../utils/notifyChallengeService.js';
import { recordPresence, liveSnapshot } from './presenceService.js';
import { recordAttendanceForWorkout } from '../utils/notifyHealthService.js';
import { scoreWindow, computeScores, windowDaysFor } from './attendanceScoreService.js';
import * as checkinDaysService from './checkinDaysService.js';
import { leaderboardIdentity } from '../utils/leaderboardIdentity.js';
import { pageArgs, finishPage } from '../utils/pagination.js';
import { createTtlCache } from '../utils/ttlCache.js';
import { consumeGymAddon, findVisitEntitlement, isMembershipCity, resolveMembershipPayoutPaise, trackMembershipEvent } from './membershipService.js';

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Inclusive [from, today] window of IST calendar days, as the bare
// "YYYY-MM-DD" strings every date column here stores (Booking.date,
// MemberAttendance.date, TrainerAttendance.date). Every analytics query used
// to derive this from Date#toISOString, i.e. the UTC day — which is 5h30m
// behind IST, so after 18:30 IST the "today" upper bound was still yesterday
// and today's attendance/revenue silently vanished from every report.
function istDateWindow(days) {
  const todayString = todayDateStringIST();
  const todayMs = new Date(`${todayString}T00:00:00+05:30`).getTime();
  const fromMs = todayMs - days * 24 * 60 * 60 * 1000;
  const fromDateString = new Date(fromMs + IST_OFFSET_MS).toISOString().slice(0, 10);
  return { fromDateString, todayString };
}


// "First-ever visit to this gym" spans BOTH attendance tables — a customer
// who's booked at gym X and later does their first member-checkin at that
// same gym X must not earn badge_earned twice. Checked across Booking AND
// MemberAttendance every time, not per-table, regardless of which flow is
// asking. excludeBookingId/excludeAttendanceId omit the very row just
// created by the caller so it isn't counted as its own "prior" visit.
export async function hasPriorVisitAtGym({ customerId, gymId, excludeBookingId, excludeAttendanceId }) {
  const [priorBooking, priorMemberVisit] = await Promise.all([
    prisma.booking.findFirst({
      where: {
        customerId, gymId, attendedAt: { not: null },
        ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      },
      select: { id: true },
    }),
    prisma.memberAttendance.findFirst({
      where: {
        customerId, gymId,
        ...(excludeAttendanceId ? { id: { not: excludeAttendanceId } } : {}),
      },
      select: { id: true },
    }),
  ]);
  return !!(priorBooking || priorMemberVisit);
}

// Gamification: badge = "first-ever attended booking at this gym" (Wave 1,
// purely a derived analytics signal, no persisted row) + a fire-and-forget
// attendance event to challenge-service (streak/coin subsystem). Called from
// every path that records a *first* real attendedAt on a booking —
// selfCheckIn, verifyAttendance, and completeBooking's manual-override
// branch — so all three verification methods count equally. Originally only
// selfCheckIn emitted badge_earned (Wave 1's known undercounting gap); this
// closes it for all three at once.
//
// `attendanceMethod` and `attendedAt` are the values just persisted on the
// Booking row, passed through to health-service so it can snapshot HOW the
// visit was proven next to the session it drafts. That provenance is what the
// insurer-grade score labels each visit with (qr_scan = gym staff scanned a
// signed QR, qr_geofence_self = poster QR + location, manual_override = the
// partner completed without any scan). The attendedAt sent is the booking's
// own, not a fresh `new Date()`: the two differ by however long the badge
// check above took, and the booking row is the record of truth. Both are
// optional so an older caller degrades to the previous behaviour (null
// provenance, which health-service treats as "unknown", never as verified).
export async function emitAttendanceSignals({ customerId, bookingId, gymId, city, source, attendanceMethod = null, attendedAt = null }) {
  try {
    const hadPriorVisit = await hasPriorVisitAtGym({ customerId, gymId, excludeBookingId: bookingId });
    if (!hadPriorVisit) {
      track('badge_earned', customerId, { gym_id: gymId, city: city ?? null });
    }
  } catch (badgeErr) {
    console.error('badge_earned check failed for booking', bookingId, badgeErr);
  }
  recordAttendanceEvent({
    userId: customerId, bookingId, gymId, attendedAt: new Date().toISOString(), source,
    idempotencyKey: `booking:${bookingId}`,
  });
  recordAttendanceForWorkout({
    userId: customerId, bookingId, gymId,
    attendedAt: attendedAt ? new Date(attendedAt).toISOString() : new Date().toISOString(),
    source, attendanceMethod,
    idempotencyKey: `booking:${bookingId}`,
  });
  // A partner who completes a session without any scan did not see the person
  // arrive, so that is not an entrance.
  if (attendanceMethod !== 'manual_override') {
    recordPresence({ gymId, customerId, kind: 'in', source: 'booking', method: 'checkin', bookingId });
  }
}

// Attendance-SaaS twin of emitAttendanceSignals, for linked members
// checking in with no booking at all (see memberCheckIn below). Shares
// hasPriorVisitAtGym's cross-table check so a member-checkin at a gym the
// customer already has a booked visit at (or vice versa) doesn't re-earn
// the badge.
export async function emitMemberAttendanceSignals({ customerId, attendanceId, gymId, city }) {
  try {
    const hadPriorVisit = await hasPriorVisitAtGym({ customerId, gymId, excludeAttendanceId: attendanceId });
    if (!hadPriorVisit) {
      track('badge_earned', customerId, { gym_id: gymId, city: city ?? null });
    }
  } catch (badgeErr) {
    console.error('badge_earned check failed for member attendance', attendanceId, badgeErr);
  }
  recordAttendanceEvent({
    userId: customerId, memberAttendanceId: attendanceId, gymId, attendedAt: new Date().toISOString(),
    source: 'member_checkin', idempotencyKey: `member-checkin:${attendanceId}`,
  });
  recordPresence({ gymId, customerId, kind: 'in', source: 'member', method: 'checkin' });
}

const WALLET_SERVICE_URL = process.env.WALLET_SERVICE_URL || 'http://wallet-service:5003';
const MEMBERSHIP_PAYOUT_TIMEOUT_MS = 3000;
// Upper bound on the small sibling reads createBooking fans out (profile,
// slot blocks, subscription candidate).
const SIBLING_CALL_TIMEOUT_MS = 3000;
const GYM_SERVICE_URL = process.env.GYM_SERVICE_URL || 'http://gym-service:5004';
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth-service:5001';
const CHALLENGE_SERVICE_URL = process.env.CHALLENGE_SERVICE_URL || 'http://challenge-service:5008';
const HEALTH_SERVICE_URL = process.env.HEALTH_SERVICE_URL || 'http://health-service:5009';
const INTERNAL_API_KEY = (process.env.INTERNAL_API_KEY || '').trim();

// Booking's money fields are Decimal in Postgres (see schema.prisma) — every
// read site below runs the fetched/created/updated row through this
// immediately after the Prisma call, before any arithmetic or JSON response,
// so a raw Decimal object is never compared with </> (which does a STRING
// compare) or added to a number (which can silently string-concatenate).
// Same convention as wallet-service's Number(...) wrapping and gym-service's
// normalizeGymMoney.
function normalizeBookingMoney(booking) {
  if (!booking) return booking;
  const out = { ...booking };
  if (out.amount != null) out.amount = Number(out.amount);
  if (out.commissionPct != null) out.commissionPct = Number(out.commissionPct);
  if (out.partnerShare != null) out.partnerShare = Number(out.partnerShare);
  if (out.payoutAmount != null) out.payoutAmount = Number(out.payoutAmount);
  return out;
}

// Fallback commission on regular (non-subscription) session bookings, used
// only if a gym-service response is somehow missing commissionPct (e.g. an
// older gym-service revision) — the real rate is per-gym, gym-service's
// Gym.commissionPct (admin-editable, defaults to 20 there too). This rate is
// untouched by the attendance-SaaS wedge — GymSubscription purchases now
// carry their own separate percentage-or-flat-fee commission computed in
// wallet-service (purchaseSubscriptionWithWallet), independent of this
// constant and of commissionPct.
const BOOKING_COMMISSION_PERCENT = Number(process.env.BOOKING_COMMISSION_PERCENT) || 20;

// Per-target headers for service-to-service calls (x-internal-key shared
// secret, plus a Google ID token on Cloud Run — see utils/googleIdToken.js —
// now required since each target's Cloud Run invoker no longer allows
// anonymous callers). Computed per call since the ID token is fetched
// async (internally cached/refreshed, so this is cheap).
async function internalHeadersFor(targetUrl) {
  return { headers: { 'x-internal-key': INTERNAL_API_KEY, ...(await googleIdTokenHeader(targetUrl)) } };
}

// Coach-journey B3: fire-and-forget ping to auth-service after a member
// check-in or a booking is marked attended. Auth flips the customer's active
// GymLink.firstVerifiedCheckinAt from null if this was their first verified
// visit to their linked gym — that's what makes a self-linked member visible
// on the partner roster (B2). Idempotent on auth's side, so a redundant ping
// is a no-op there; never awaited by the caller and never allowed to throw,
// the same contract as notifyCustomer's catch-and-drop usage.
function pingGymLinkCheckedIn(userId, gymId) {
  internalHeadersFor(AUTH_SERVICE_URL)
    .then((headers) => axios.post(`${AUTH_SERVICE_URL}/internal/gym-links/checked-in`, { userId, gymId }, headers))
    .catch((err) => {
      console.error(`gym-link checked-in ping failed for user ${userId} gym ${gymId}:`, err.message);
    });
}

// Coach-journey B3: the partner "first visit" badge. firstVisit is true only
// when the customer opted in (User.firstVisitBadgeConsent, auth-service) AND
// this booking's attendance is their first-ever check-in at ANY gym — no
// earlier attended booking, MemberAttendance or IndependentCheckIn exists.
//
// Map of customerId -> earliest attendance instant (ms) across all three
// check-in sources, batched over the list's customers (getGymBookings) or a
// single id (verifyAttendance).
async function firstVisitEarliestByCustomer(customerIds) {
  const [bookingMins, memberMins, independentMins] = await Promise.all([
    prisma.booking.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customerIds }, attendedAt: { not: null } },
      _min: { attendedAt: true },
    }),
    prisma.memberAttendance.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customerIds } },
      _min: { checkedInAt: true },
    }),
    prisma.independentCheckIn.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customerIds } },
      _min: { checkedInAt: true },
    }),
  ]);
  const earliest = new Map();
  const consider = (customerId, at) => {
    if (at == null) return;
    const t = new Date(at).getTime();
    const cur = earliest.get(customerId);
    if (cur == null || t < cur) earliest.set(customerId, t);
  };
  for (const g of bookingMins) consider(g.customerId, g._min.attendedAt);
  for (const g of memberMins) consider(g.customerId, g._min.checkedInAt);
  for (const g of independentMins) consider(g.customerId, g._min.checkedInAt);
  return earliest;
}

// True iff `booking` is the customer's first-ever attendance (its attendedAt
// IS the earliest instant across the union) and they consented to the badge.
function isFirstVisit(booking, consent, earliestByCustomer) {
  if (!consent || !booking.attendedAt) return false;
  const earliest = earliestByCustomer.get(booking.customerId);
  if (earliest == null) return false;
  return new Date(booking.attendedAt).getTime() === earliest;
}

// Best-effort single-booking flag for verifyAttendance's response. Any
// failure degrades to false — the verification itself already succeeded, so
// the badge lookup must never be what fails it.
async function firstVisitFlagForBooking(booking) {
  try {
    const [profileRes, earliest] = await Promise.all([
      axios.get(`${AUTH_SERVICE_URL}/internal/${booking.customerId}`, await internalHeadersFor(AUTH_SERVICE_URL)),
      firstVisitEarliestByCustomer([booking.customerId]),
    ]);
    const consent = profileRes.data?.firstVisitBadgeConsent === true;
    return isFirstVisit(booking, consent, earliest);
  } catch (_) {
    return false;
  }
}

// Shared by every partner-facing, gym-scoped read (bookings, sales summary,
// attendance summary, and now gym analytics) — fetches the gym from
// gym-service and throws unless the requesting partner actually owns it.
// Returns the gym object so callers that also need gym fields (e.g.
// commissionPct) don't have to fetch it twice.
export async function assertPartnerOwnsGym(gymId, partnerId) {
  let gym;
  try {
    const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
    gym = gymRes.data?.data || gymRes.data;
  } catch (_) {
    throw { status: 404, error: 'Gym not found' };
  }
  if (!gym || gym.partnerId !== partnerId) throw { status: 403, error: 'Forbidden' };
  return gym;
}

// Best-effort customer name lookup for the early-scan confirmation dialog —
// same single-user internal call pattern as notifyCustomer.js. Never blocks
// the flow: a lookup failure just falls back to a generic label.
async function fetchCustomerName(customerId) {
  try {
    const res = await axios.get(`${AUTH_SERVICE_URL}/internal/${customerId}`, await internalHeadersFor(AUTH_SERVICE_URL));
    const user = res.data?.data || res.data;
    return user?.name || null;
  } catch (_) {
    return null;
  }
}

// Denormalizes gym city onto analytics events (booking/wallet events
// otherwise carry no geo dimension at all, making city-level conversion
// analysis require a join nothing currently does). Memoized rather than
// fetched fresh every time — this is for analytics properties, not anything
// transactional, so a ~1hr-stale city name is an acceptable tradeoff for
// not adding a gym-service round trip to every tracked event. Fails open to
// null: a lookup failure must never block the booking/wallet flow it's
// attached to.
const GYM_CITY_CACHE_TTL_MS = 60 * 60 * 1000;
const gymCityCache = new Map(); // gymId -> { city, expiresAt }

async function getGymCity(gymId) {
  const cached = gymCityCache.get(gymId);
  if (cached && cached.expiresAt > Date.now()) return cached.city;
  try {
    const res = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
    const city = (res.data?.data || res.data)?.city ?? null;
    gymCityCache.set(gymId, { city, expiresAt: Date.now() + GYM_CITY_CACHE_TTL_MS });
    return city;
  } catch (_) {
    return null;
  }
}

// Small in-process "gym card" cache for the customer-facing lists that need
// a gym's display fields for every booking/visit/warning row
// (getCustomerBookings, getVisitedGyms, getMyAttendanceWarnings). Without it
// each request makes one gym-service call per distinct gym, and each of those
// loads the full gym + all images. Per-instance only (no shared store), so
// staleness is bounded by the TTL: a renamed gym or new cover photo shows up
// in these lists within GYM_CARD_CACHE_TTL_MS. Concurrent misses for the same
// gym share one in-flight request; failures are never cached.
const GYM_CARD_CACHE_TTL_MS = 5 * 60 * 1000;
const GYM_CARD_CACHE_MAX = 500;
const GYM_CARD_FETCH_TIMEOUT_MS = 5000;
const gymCardCache = new Map(); // gymId -> { card, expiresAt }
const gymCardInflight = new Map(); // gymId -> Promise<card|null>

// Test hook: drop all cached/in-flight cards.
export function _resetGymCardCache() {
  gymCardCache.clear();
  gymCardInflight.clear();
}

function rememberGymCard(gymId, card) {
  if (gymCardCache.size >= GYM_CARD_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of gymCardCache) if (v.expiresAt <= now) gymCardCache.delete(k);
    // Still full of live entries: evict the oldest insertion.
    if (gymCardCache.size >= GYM_CARD_CACHE_MAX) gymCardCache.delete(gymCardCache.keys().next().value);
  }
  gymCardCache.set(gymId, { card, expiresAt: Date.now() + GYM_CARD_CACHE_TTL_MS });
}

// Resolves to { id, name, address, city, lat, lng, imageUrl } or null when the
// gym could not be loaded (never throws).
function getGymCard(gymId) {
  const hit = gymCardCache.get(gymId);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.card);
  const pending = gymCardInflight.get(gymId);
  if (pending) return pending;
  const p = (async () => {
    try {
      const res = await axios.get(
        `${GYM_SERVICE_URL}/internal/${gymId}`,
        { ...(await internalHeadersFor(GYM_SERVICE_URL)), timeout: GYM_CARD_FETCH_TIMEOUT_MS }
      );
      // Wrapped ({data}) or bare body; an explicit `data: null` means no gym.
      const gym = res.data && Object.hasOwn(res.data, 'data') ? res.data.data : res.data;
      if (!gym) return null;
      const card = {
        id: gym.id,
        name: gym.name,
        address: gym.address,
        city: gym.city,
        lat: gym.lat,
        lng: gym.lng,
        imageUrl: gym.images?.[0]?.url || null,
      };
      rememberGymCard(gymId, card);
      return card;
    } catch (_) {
      return null;
    } finally {
      gymCardInflight.delete(gymId);
    }
  })();
  gymCardInflight.set(gymId, p);
  return p;
}

const RESERVE_MAX_ATTEMPTS = 4;
const RESERVE_RETRY_BASE_MS = 40;

// How long a booking can sit at `pending` before we treat it as stuck rather
// than "the request is still in flight" — must comfortably exceed the time
// createBooking normally takes between reserving the slot and confirming it
// (a couple of network calls), so a booking genuinely mid-request is never
// mistaken for an orphan.
const PENDING_STALE_MS = 2 * 60 * 1000;

function isStalePending(booking) {
  return booking.status === 'pending' && (Date.now() - new Date(booking.createdAt).getTime()) > PENDING_STALE_MS;
}

function debitIdempotencyKey(bookingId) {
  return `booking-debit-${bookingId}`;
}

// A booking can get stuck at `pending` if the process dies between
// reserveBookingSlot committing and the final confirm step in createBooking
// (e.g. a Cloud Run instance recycled mid-request) — there would otherwise
// be no way to tell whether the customer was actually charged, so no safe
// way to let them cancel or retry that slot.
//
// - Subscription-covered bookings never hit the wallet at all, so nothing
//   could have been charged in that window — just confirm it directly.
// - Paid bookings: ask wallet-service whether the debit tagged with this
//   booking's idempotency key actually landed. If yes, the customer WAS
//   charged, so confirm it (never delete a booking someone already paid
//   for). If no, nothing was charged, so release the slot by deleting the
//   stale row.
//
// Returns the resulting booking if it's now real (confirmed), or null if it
// was released. A non-stale `pending` booking (still genuinely in flight)
// is returned unchanged.
async function reconcileStalePendingBooking(booking) {
  if (!isStalePending(booking)) return booking;

  if (booking.coverage) return normalizeBookingMoney(await confirmReservation(prisma, booking));
  if (booking.subscriptionId) {
    return prisma.booking.update({ where: { id: booking.id }, data: { status: 'confirmed' } })
      .then(normalizeBookingMoney).catch(() => null);
  }

  try {
    const res = await axios.get(
      `${WALLET_SERVICE_URL}/internal/transactions/by-key/${debitIdempotencyKey(booking.id)}`,
      await internalHeadersFor(WALLET_SERVICE_URL)
    );
    const wasCharged = !!res.data?.data;
    if (wasCharged) {
      return prisma.booking.update({ where: { id: booking.id }, data: { status: 'confirmed' } })
        .then(normalizeBookingMoney).catch(() => null);
    }
    const { count } = await prisma.booking.deleteMany({ where: { id: booking.id, status: 'pending' } });
    return count ? null : booking;
  } catch (_) {
    // wallet-service unreachable — leave it pending, reconcile again next time
    return booking;
  }
}

// Atomically checks for a duplicate active booking and slot capacity, then
// inserts the booking as `pending` — all inside one Serializable transaction
// so two concurrent requests for the last open slot can't both pass the
// capacity check before either inserts (Postgres's serializable snapshot
// isolation aborts the loser, which Prisma surfaces as error code P2034).
// The row is created `pending`, not `confirmed`, specifically so this
// transaction never has to stay open across the wallet-debit network call
// that follows in createBooking — it commits (or releases) purely locally.
// Subscription-covered bookings under the legacy "upfront" payout model
// never pay out a per-session partner share here (the partner was already
// paid in full at subscription purchase) — but current ("perVisit")
// subscriptions split the plan's already-collected partnerShare evenly
// across its days and pay one slice per completed visit, so the partner's
// earnings actually track attendance instead of being fixed at purchase.
function bookingCommissionFields(amount, subscriptionId, gymCommissionPct, subscription) {
  if (subscriptionId) {
    // Rides along on the same serialized subscription object as
    // commissionPct/partnerShare/days — see wallet-service's
    // serializeSubscription, which spreads the raw GymSubscription row.
    const isAttendanceSaas = !!subscription?.isAttendanceSaas;
    if (subscription?.payoutModel === 'upfront') return { commissionPct: null, partnerShare: null, isAttendanceSaas };
    const perVisitShare = Math.round((subscription.partnerShare / subscription.days) * 100) / 100;
    return { commissionPct: subscription.commissionPct, partnerShare: perVisitShare, isAttendanceSaas };
  }
  // Per-gym override (gym-service's Gym.commissionPct, admin-editable) takes
  // priority; the env constant only ever fires for a gym-service response
  // that's missing the field (shouldn't happen post-migration, but this is
  // cheaper than trusting that).
  const commissionPct = gymCommissionPct ?? BOOKING_COMMISSION_PERCENT;
  const partnerShare = Math.round(amount * (1 - commissionPct / 100) * 100) / 100;
  return { commissionPct, partnerShare, isAttendanceSaas: false };
}

const NEEDS_CLEARANCE_CHECK = Symbol('needs clearance check');

export async function membershipClearanceRequired(customerId) {
  try {
    const response = await axios.get(
      `${WALLET_SERVICE_URL}/coaching/internal/${customerId}`,
      { ...(await internalHeadersFor(WALLET_SERVICE_URL)), timeout: SIBLING_CALL_TIMEOUT_MS },
    );
    return response.data?.data?.clearanceRequired !== false;
  } catch (error) {
    warnFailure('booking_clearance_lookup_failed', error);
    return true;
  }
}

async function reserveBookingSlot({ customerId, gymId, classId = null, date, startTime, endTime, amount, capacity, candidateSubscription = null, gym }) {
  // A class booking's "duplicate" and "capacity" identity is scoped by
  // classId instead of startTime — two different classes (or a class and a
  // walk-in slot) can legitimately share the same startTime at the same
  // gym, so classId:null on the plain-slot side keeps the two capacity
  // pools from leaking into each other (see the amended
  // booking_unique_active_slot index and the new
  // booking_unique_active_class_occurrence index, both from the migration
  // that introduced classId).
  const dupeWhere = classId
    ? { customerId, classId, date, status: { not: 'cancelled' } }
    : { customerId, gymId, date, startTime, classId: null, status: { not: 'cancelled' } };
  const duplicateError = classId ? 'You already have a booking for this class' : 'You already have a booking for this slot';
  const visit = new Date(`${date}T${startTime}:00+05:30`);
  const networkEligible = !classId && isMembershipCity(gym.city) && Number.isFinite(+visit);
  let clearanceVerified = false;

  for (let attempt = 1; attempt <= RESERVE_MAX_ATTEMPTS; attempt++) {
    // Reconcile a stale pending duplicate BEFORE opening the transaction —
    // reconciliation can make an HTTP call to wallet-service, which must
    // never run inside an open DB transaction (see below). A duplicate
    // that's still fresh (or a real confirmed booking) comes back unchanged
    // and correctly rejects this attempt, same as before.
    const existingDuplicate = await prisma.booking.findFirst({ where: dupeWhere });
    if (existingDuplicate) {
      const reconciled = await reconcileStalePendingBooking(existingDuplicate);
      if (reconciled) {
        throw { status: 409, error: duplicateError };
      }
      // else: reconciliation released the stale row — fall through and reserve fresh
    }

    try {
      const created = await prisma.$transaction(async (tx) => {
        const duplicate = await tx.booking.findFirst({ where: dupeWhere, select: { id: true } });
        if (duplicate) {
          throw { status: 409, error: duplicateError };
        }

        // Two separate, non-overlapping capacity pools: a class's own
        // capacity (scoped by classId), or the gym's plain-slot capacity
        // (scoped by gymId+startTime, explicitly excluding class bookings
        // so they never eat into each other's advertised availability).
        const capacityWhere = classId
          ? { classId, date, status: { not: 'cancelled' } }
          : { gymId, date, startTime, classId: null, status: { not: 'cancelled' } };
        const activeCount = await tx.booking.count({ where: capacityWhere });
        if (activeCount >= capacity) {
          throw { status: 409, error: 'Slot is full' };
        }

        // Decide coverage in the same serializable transaction
        // as the insert — otherwise two concurrent requests for two
        // different slots at the same gym/day can each read "not used
        // today" before either commits, granting two free sessions in one
        // day. Postgres's serializable snapshot isolation detects the
        // resulting read-write conflict on this predicate (same as the
        // duplicate/capacity checks above) and aborts one side as P2034,
        // which the retry loop below already handles. Deliberately NOT
        // scoped by classId — a subscription covers one visit per gym per
        // day regardless of activity type (session vs. class), and the
        // perVisit payout math assumes one payout slice per day of use; see
        // createBooking for why a paid class never reaches this branch at
        // all (candidateSubscription is never passed for one).
        let subscriptionId = null;
        let subscription = null;
        let entitlement = null;
        let addon = null;
        if (networkEligible || candidateSubscription) {
          const usedToday = await tx.booking.findFirst({
            where: {
              customerId, gymId, date, status: { not: 'cancelled' },
              OR: [{ subscriptionId: { not: null } }, { coverage: { not: null } }],
            },
            select: { id: true },
          });
          if (!usedToday) {
            if (networkEligible) {
              const now = new Date();
              entitlement = await findVisitEntitlement(tx, customerId, now, visit);
              if (entitlement?.requiresClearance && !clearanceVerified) throw NEEDS_CLEARANCE_CHECK;
              if (!entitlement) addon = await consumeGymAddon(tx, customerId, visit > now ? visit : now);
            }
            if (!entitlement && !addon) {
              subscription = candidateSubscription;
              subscriptionId = subscription?.id ?? null;
            }
          }
        }

        const coverage = entitlement ? 'entitlement' : addon ? 'addon' : null;
        if (gym.marketplaceEnabled === false && !coverage) throw { status: 404, error: 'Gym not found' };
        const commission = coverage
          ? { partnerShare: (await resolveMembershipPayoutPaise(tx, gymId)) / 100, isAttendanceSaas: gym.attendanceSaasOptedOut !== true }
          : bookingCommissionFields(amount, subscriptionId, gym.commissionPct, subscription);
        const booking = await tx.booking.create({
          data: {
            customerId, gymId, classId, date, startTime, endTime, amount: coverage ? 0 : amount, status: 'pending', subscriptionId,
            ...(coverage ? { coverage, entitlementId: entitlement?.id, addonBalanceId: addon?.id } : {}),
            ...commission,
          },
        });
        return { booking, addonRemaining: addon ? addon.remaining - 1 : null };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (created.addonRemaining !== null) {
        trackMembershipEvent(() => track('membership_addon_visit_consumed', customerId, {
          gym_id: gymId, remaining: created.addonRemaining,
        }));
      }
      return normalizeBookingMoney(created.booking);
    } catch (err) {
      // Learn the customer's current clearance outside the database
      // transaction, then decide coverage again in a fresh snapshot.
      if (err === NEEDS_CLEARANCE_CHECK) {
        if (await membershipClearanceRequired(customerId)) {
          throw { status: 409, error: 'Medical clearance is required before booking a gym visit', code: 'CLEARANCE_REQUIRED' };
        }
        clearanceVerified = true;
        attempt--;
        continue;
      }
      // Business-rule rejection (duplicate slot / full slot) — surface immediately, don't retry.
      if (err && err.status) throw err;

      // P2034 = Prisma's mapping of a Postgres serialization failure (SQLSTATE
      // 40001) inside an interactive transaction: a concurrent booking for
      // this exact slot committed between our count check and insert. Retry
      // from scratch rather than surfacing a transient error to the customer.
      if (err?.code === 'P2034' && attempt < RESERVE_MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, RESERVE_RETRY_BASE_MS * attempt));
        continue;
      }

      // Unique-violation on one of the partial indexes (see migrations
      // 20260717130000_booking_indexes_and_unique_slot and
      // 20260807020000_add_booking_class_support) — belt-and-suspenders
      // backstop in case two transactions both slipped past the findFirst
      // duplicate check; shouldn't happen under Serializable, cheap to guard.
      if (err?.code === 'P2002') {
        throw { status: 409, error: duplicateError };
      }

      throw err;
    }
  }
}

// Fires notifications when a booking is confirmed by the partner.
// Separate from the payment-success path so partners have a chance to review.
async function notifyOnConfirmation(booking, { customerId, gymId, date, startTime, subscriptionId, city }) {
  track('booking_confirmed', customerId, {
    booking_id: booking.id, gym_id: gymId, amount: booking.amount, date, start_time: startTime,
    via: subscriptionId || booking.coverage ? 'subscription' : 'wallet', city,
  });

  notifyPartner(gymId, booking).catch(error => warnFailure('booking_notification_failed', error));
  notifyCustomer(customerId, {
    title: 'Booking confirmed',
    // A plan-covered session charges nothing; "₹299 debited" there was false.
    body: subscriptionId || booking.coverage
      ? `Your session on ${booking.date} at ${formatSlotTime(booking.startTime)} is confirmed. Covered by your plan.`
      : `Your session on ${booking.date} at ${formatSlotTime(booking.startTime)} is confirmed. ₹${booking.amount} paid from your wallet.`,
    data: { type: 'booking_confirmed', bookingId: booking.id, date: booking.date },
  }).catch(error => warnFailure('booking_notification_failed', error));
}

export async function createBooking(customerId, { gymId, date, startTime, endTime, classId }) {
  try {
    let gym;
    let cls = null;
    // For a class booking, the class's own recurring schedule governs the
    // actual startTime/endTime — whatever the client sent for those fields
    // (if anything) is ignored.
    let effectiveStartTime = startTime;
    let effectiveEndTime = endTime;

    if (classId) {
      try {
        const response = await axios.get(
          `${GYM_SERVICE_URL}/internal/classes/${classId}`,
          await internalHeadersFor(GYM_SERVICE_URL)
        );
        cls = response.data.data || response.data;
      } catch (err) {
        throw { status: 404, error: 'Class not found' };
      }

      if (cls.gymId !== gymId) {
        throw { status: 404, error: 'Class not found' };
      }
      if (!cls.isActive) {
        throw { status: 404, error: 'This class is no longer offered' };
      }
      if (!cls.gymIsActive || !cls.gymIsApproved) {
        throw { status: 404, error: 'Gym not found' };
      }
      if (getDayOfWeek(date) !== cls.dayOfWeek) {
        throw { status: 400, error: 'This class is not held on the selected date' };
      }
      if ((cls.cancelledDates || []).includes(date)) {
        throw { status: 409, error: 'This class occurrence has been cancelled' };
      }

      effectiveStartTime = cls.startTime;
      effectiveEndTime = cls.endTime;

      // Still need the gym row itself for partnerId/commissionPct/city below.
      try {
        const response = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
        gym = response.data.data || response.data;
      } catch (err) {
        throw { status: 404, error: 'Gym not found' };
      }
    } else {
      // 1. Fetch gym details from gym-service — pass startTime+date so the
      // response resolves the correct per-slot price (falls back to
      // sessionPrice server-side if this slot has no explicit price set)
      // and tells us whether this startTime actually falls within the
      // gym's operating hours for that day (isValidSlot) — this is now the
      // only guard against a booking landing in a closed midday gap, so a
      // failed/missing check here must fail closed, not open.
      try {
        const response = await axios.get(
          `${GYM_SERVICE_URL}/internal/${gymId}?startTime=${encodeURIComponent(startTime)}&date=${encodeURIComponent(date)}`,
          await internalHeadersFor(GYM_SERVICE_URL)
        );
        gym = response.data.data || response.data;
      } catch (err) {
        throw { status: 404, error: 'Gym not found' };
      }
      if (gym.isValidSlot === false) {
        throw { status: 400, error: 'This time is outside the gym\'s operating hours' };
      }
    }

    // /internal/:id (unlike gym-service's own public getGymById) returns the
    // raw row with no approval/active filtering — enforce it here, otherwise
    // an unapproved or deactivated gym (invisible everywhere else: discovery,
    // detail, reviews) could still take paid bookings.
    if (!gym.isActive || !gym.isApproved) {
      throw { status: 404, error: 'Gym not found' };
    }

    // SaaS-only gyms can take network visits in Gurugram. The reservation
    // transaction verifies coverage before admitting a booking there.
    if (gym.marketplaceEnabled === false && (classId || !isMembershipCity(gym.city))) {
      throw { status: 404, error: 'Gym not found' };
    }

    // Blocks the cheap version of self-booking fraud — a partner using their
    // own login to book (and complete, and review) their own gym to inflate
    // attendance/rating numbers. Doesn't catch a partner using a second
    // account with a different phone number; that needs real multi-account
    // detection, not an id comparison.
    if (gym.partnerId === customerId) {
      throw { status: 403, error: 'You cannot book a session at your own gym' };
    }

    const capacity = classId ? cls.capacity : gym.capacity;
    // An "included" class booking (price null) has no monetary value of its
    // own — its partner payout comes entirely from the covering
    // subscription's own per-visit share (see bookingCommissionFields),
    // exactly like a subscription-covered plain session, so 0 here is
    // correct and doesn't overstate revenue analytics.
    const amount = classId ? (cls.price ?? 0) : (gym.resolvedSlotPrice ?? gym.sessionPrice);

    if (isSlotInPastOrTooSoon(date, effectiveStartTime)) {
      throw {
        status: 400,
        error: 'This slot has already passed or starts too soon to book'
      };
    }

    // 1a/1b/1c. Three independent reads — profile (auth-service), slot block
    // (gym-service) and subscription candidate (wallet-service) — started
    // together instead of back to back, then evaluated below in the original
    // order so error precedence is unchanged: profile (fail-closed 400s)
    // first, then the 409 block, then the subscription lookup (any failure
    // falls through to the normal paid flow). A short timeout bounds each so
    // one slow dependency can't stall the booking.
    //
    // A class with a set price is always charged that amount regardless of
    // subscription status (see amount above) — it must never even look up a
    // candidate subscription, so it can never accidentally consume the
    // daily subscription quota.
    const classIsAlwaysPaid = !!(classId && cls.price != null);
    const [profileSettled, blocksSettled, subSettled] = await Promise.allSettled([
      (async () => axios.get(
        `${AUTH_SERVICE_URL}/internal/${customerId}`,
        { ...(await internalHeadersFor(AUTH_SERVICE_URL)), timeout: SIBLING_CALL_TIMEOUT_MS }
      ))(),
      (async () => axios.get(
        `${GYM_SERVICE_URL}/internal/blocks/${gymId}?date=${encodeURIComponent(date)}`,
        { ...(await internalHeadersFor(GYM_SERVICE_URL)), timeout: SIBLING_CALL_TIMEOUT_MS }
      ))(),
      classIsAlwaysPaid
        ? Promise.resolve(null)
        : (async () => axios.get(
            `${WALLET_SERVICE_URL}/internal/subscriptions/active?customerId=${customerId}&gymId=${gymId}&date=${encodeURIComponent(date)}`,
            { ...(await internalHeadersFor(WALLET_SERVICE_URL)), timeout: SIBLING_CALL_TIMEOUT_MS }
          ))(),
    ]);

    // 1a. Require a complete profile (name + date of birth) before booking —
    // both are optional at OTP signup, so a customer can otherwise reach
    // this endpoint before ever filling them in. Mirrors the app's own
    // pre-booking check, enforced here too since that check is client-side only.
    if (profileSettled.status === 'rejected') {
      // auth-service unreachable — fail closed, same as a missing profile,
      // rather than silently letting an unverifiable booking through.
      throw {
        status: 400,
        error: 'Could not verify your profile — please try again'
      };
    }
    {
      const profile = profileSettled.value.data;
      if (!profile?.name?.trim() || !profile?.dateOfBirth) {
        throw {
          status: 400,
          error: 'Please add your name and date of birth before booking'
        };
      }
    }

    // 1b. Check if the slot is blocked — shared with class bookings too: a
    // gym-wide SlotBlock at this date/startTime (e.g. "closed for
    // maintenance") closes a class occurrence at that same time as well,
    // same physical location. One-off class-only cancellations use
    // GymClassCancellation instead (checked above via cancelledDates).
    // Uses gym-service's internal read route (the partner-only /:id/blocks
    // route rejects service callers). A failed lookup is non-critical and
    // lets the booking proceed, but is logged so it is visible.
    if (blocksSettled.status === 'rejected') {
      console.warn(
        `slot-block check failed for gym ${gymId} ${date} — allowing booking:`,
        blocksSettled.reason?.message || blocksSettled.reason
      );
    } else {
      const blocks = blocksSettled.value?.data?.data;
      const isBlocked = Array.isArray(blocks) && blocks.some(b => b.startTime === effectiveStartTime);
      if (isBlocked) {
        throw { status: 409, error: 'This slot has been blocked by the gym' };
      }
    }

    // 1c. Subscription entitlement check — does this customer have an active
    // subscription for this gym, and have they already used their one free
    // visit at this gym today? Any failure here (wallet-service
    // unreachable, etc.) falls through to the normal paid flow below — an
    // outage must never silently grant free access.
    // These are only a CANDIDATE — whether this booking actually ends up
    // subscription-covered is decided atomically inside reserveBookingSlot's
    // transaction (see there for why), so don't trust this subscriptionId
    // for anything money-related below; use reservation.subscriptionId.
    let candidateSubscription = null;
    let candidateSubscriptionId = null;
    let candidateViaGiftDay = false;
    if (subSettled.status === 'fulfilled' && subSettled.value?.data?.data?.active) {
      const subData = subSettled.value.data.data;
      candidateSubscription = subData.subscription;
      candidateSubscriptionId = candidateSubscription.id;
      candidateViaGiftDay = !!subData.viaGiftDay;
    }

    // A class with no price (price null) is a subscription-only perk, not
    // pay-per-session — no active subscription means no access, full stop,
    // unlike a plain session which always falls through to the paid flow.
    if (classId && cls.price == null && !candidateSubscription) {
      throw { status: 403, error: 'An active subscription at this gym is required to book this class' };
    }

    // 2-3. Reserve the slot: duplicate-booking, capacity, and subscription-
    // quota checks plus the insert happen atomically (see reserveBookingSlot)
    // so two concurrent requests can't both pass any of those checks. The
    // row lands as `pending` — a real reservation, not yet paid for.
    let reservation;
    try {
      reservation = await reserveBookingSlot({
        customerId, gymId, classId: classId || null, date,
        startTime: effectiveStartTime, endTime: effectiveEndTime,
        amount, capacity, candidateSubscription, gym,
      });
    } catch (err) {
      if (err?.status === 409 && err.error === 'Slot is full') {
        track('booking_failed', customerId, { gym_id: gymId, class_id: classId || undefined, reason: 'slot_full', date, start_time: effectiveStartTime, city: gym.city });
      }
      throw err;
    }

    // The DB row is the source of truth for whether this booking actually
    // landed as subscription-covered — the candidate above may have lost the
    // atomic "used today" check to a concurrent booking.
    const subscriptionId = reservation.subscriptionId;

    // An "included" class (price null) has no standalone price to fall back
    // to — unlike a plain session, which always has a real resolvedSlotPrice
    // and so correctly becomes a normal paid booking if it loses the atomic
    // same-day quota race, an included class that loses that race has
    // amount=0 and nothing sensible to charge. Reject clearly instead of
    // silently attempting a phantom ₹0 wallet debit below.
    if (classId && cls.price == null && !subscriptionId) {
      await prisma.booking.delete({ where: { id: reservation.id } }).catch(error => logFailure('booking_reservation_cleanup_failed', error));
      throw { status: 409, error: "You've already used your subscription visit at this gym today" };
    }

    // This booking used one of the customer's redeemable gift-day visits
    // (see wallet-service's getGiftEligibleLapsedSubscription) — best-effort,
    // fire-and-forget, same pattern as the referral-credit call in
    // completeBooking. A failure here just means the next redemption re-uses
    // a stale count, which self-corrects on its own next success. Only fires
    // if the candidate subscription actually won the atomic check above.
    if (subscriptionId && subscriptionId === candidateSubscriptionId && candidateViaGiftDay) {
      axios.post(
        `${WALLET_SERVICE_URL}/internal/subscriptions/${subscriptionId}/redeem-gift-day`,
        {},
        await internalHeadersFor(WALLET_SERVICE_URL)
      ).catch(error => logFailure('booking_gift_day_redemption_failed', error));
    }

    // Debit the customer only for an uncovered booking. Reserve the slot
    // first so the call stays outside the database transaction.
    if (!subscriptionId && !reservation.coverage) {
      try {
        await axios.post(`${WALLET_SERVICE_URL}/${customerId}/debit`, {
          amount,
          description: classId ? `Class booking: ${cls.name}` : 'Gym session booking',
          // Tags this debit to this specific reservation so a retry/
          // reconciliation of the same booking can never double-charge it
          // (see reconcileStalePendingBooking) — same key convention
          // (bookingId-based, no classId-specific prefix) for both booking
          // kinds, since reconcileStalePendingBooking looks it up purely by
          // booking id regardless of type.
          idempotencyKey: debitIdempotencyKey(reservation.id),
        }, await internalHeadersFor(WALLET_SERVICE_URL));
      } catch (err) {
        // The debit call itself failed — but a network blip/timeout can
        // throw here even when the debit actually landed server-side (the
        // request succeeded but the response was lost). Check via the
        // idempotency key before assuming it didn't: deleting a reservation
        // the customer was actually charged for would be worse than the bug
        // this whole mechanism exists to prevent.
        // A 4xx is wallet-service answering "no" (insufficient balance, bad
        // request) - a definite not-charged. Anything else (timeout, dropped
        // connection, 5xx) means the debit may have committed.
        const walletRefused = err.response?.status >= 400 && err.response?.status < 500;
        let actuallyCharged = false;
        let chargeUnknown = false;
        try {
          const check = await axios.get(
            `${WALLET_SERVICE_URL}/internal/transactions/by-key/${debitIdempotencyKey(reservation.id)}`,
            await internalHeadersFor(WALLET_SERVICE_URL)
          );
          actuallyCharged = !!check.data?.data;
        } catch (_) {
          chargeUnknown = !walletRefused;
        }

        if (chargeUnknown) {
          // Neither the debit nor the lookup gave an answer. This used to
          // delete the reservation and say "Insufficient wallet balance" -
          // so a customer whose debit had landed lost both the money and the
          // slot, with nothing left to reconcile. Keep it `pending` instead;
          // reconcileStalePendingBooking settles it by the same idempotency
          // key once wallet-service answers (confirm if charged, release if
          // not), and the customer is told to check rather than told no.
          track('booking_failed', customerId, { gym_id: gymId, class_id: classId || undefined, reason: 'payment_unconfirmed', amount, city: gym.city });
          throw {
            status: 503,
            error: "We couldn't confirm your payment yet. Check My sessions in a minute before booking again.",
            code: 'PAYMENT_UNCONFIRMED',
          };
        }

        if (!actuallyCharged) {
          // Genuinely not charged — release the reservation so the slot goes
          // back to looking untouched.
          await prisma.booking.delete({ where: { id: reservation.id } }).catch(error => logFailure('booking_reservation_cleanup_failed', error));
          track('booking_failed', customerId, { gym_id: gymId, class_id: classId || undefined, reason: 'insufficient_balance', amount, city: gym.city });
          throw {
            status: 400,
            error: err.response?.data?.error || 'Insufficient wallet balance'
          };
        }
        // else: actuallyCharged, so booking stays pending (charged but not yet confirmed by partner)
      }
    }

    // 5. Payment succeeded (or wasn't needed) — the booking is confirmed now.
    // Instant confirmation (2026-10-08): a paid booking is a booking; the gym
    // is told, not asked. It used to wait `pending` for a partner tap that the
    // 2-minute stale-pending self-heal overrode anyway - so customers saw
    // "pending gym confirmation" for a booking nobody would ever reject, and a
    // cancel in those two minutes got a different refund than one after.
    track('booking_created', customerId, {
      booking_id: reservation.id, gym_id: gymId, class_id: classId || undefined, amount: reservation.amount, date, start_time: effectiveStartTime,
      via: subscriptionId || reservation.coverage ? 'subscription' : 'wallet', city: gym.city,
    });

    // One round trip on the normal path: update() with the same status guard
    // the old updateMany had, returning the row. When the guard does not match
    // (already confirmed/cancelled concurrently) or the row is gone, update()
    // throws P2025 - which maps to exactly the old behaviour: no write, then
    // return whatever the row currently is (or the reservation if deleted).
    const confirmed = normalizeBookingMoney(await confirmReservation(prisma, reservation));

    // booking_confirmed event, the partner's push and the customer's
    // "Booking confirmed" push - the same as a partner confirmation sends.
    await notifyOnConfirmation(confirmed, {
      customerId, gymId, date, startTime: confirmed.startTime, subscriptionId, city: gym.city,
    });

    return { ...confirmed, qrToken: signQrToken(confirmed.id, confirmed.gymId) };
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

// Tiered cancellation refund policy — how much of the session amount comes
// back depends on how much notice the customer gave before the slot starts.
// Mirrored (for display only, never trusted) on the app's policy screen so it
// can show the applicable tier before the customer confirms — this function
// is the only place that actually decides the refund. Admin-portal-editable
// via CancellationPolicySetting; DEFAULT_TIERS is only the seed/fallback.
const DEFAULT_CANCELLATION_TIERS = [
  { maxHoursNotice: 1, blocked: true, refundRate: 0 },
  { maxHoursNotice: 4, blocked: false, refundRate: 0.3 },
  { maxHoursNotice: 8, blocked: false, refundRate: 0.5 },
  { maxHoursNotice: null, blocked: false, refundRate: 1.0 },
];

// createBooking's final pending -> confirmed step. Exported (with the client
// injectable) so test/confirmReservationDb.test.js can run it against a real DB.
export async function confirmReservation(db, reservation) {
  try {
    return await db.booking.update({
      where: { id: reservation.id, status: 'pending' },
      data: { status: 'confirmed' },
    });
  } catch (e) {
    if (e?.code !== 'P2025') throw e;
    return (await db.booking.findUnique({ where: { id: reservation.id } })) ?? reservation;
  }
}

export async function getCancellationPolicy() {
  const row = await prisma.cancellationPolicySetting.findUnique({ where: { id: 1 } });
  return { tiers: row ? row.tiers : DEFAULT_CANCELLATION_TIERS, updatedAt: row?.updatedAt ?? null };
}

// cancelBooking's refund tiers are read on every cancel; cache them briefly.
// Per-instance cache: updateCancellationPolicy evicts on the instance that
// served the write, but OTHER Cloud Run instances only converge when their
// entry expires - hence the short 15s TTL (worst-case staleness window).
// Failures are never cached (see utils/ttlCache.js). Only cancelBooking's
// refund calc uses the cache; the admin GET endpoint always reads fresh.
const POLICY_CACHE_KEY = 'cancellation-policy';
const policyCache = createTtlCache(15_000);
export function clearCancellationPolicyCache() { policyCache.clear(); }

export async function updateCancellationPolicy(tiers, updatedBy, expectedUpdatedAt) {
  if (!Array.isArray(tiers) || !tiers.length) {
    throw { status: 400, error: 'tiers must be a non-empty array' };
  }
  for (const t of tiers) {
    if (typeof t.refundRate !== 'number' || t.refundRate < 0 || t.refundRate > 1) {
      throw { status: 400, error: 'each tier needs a refundRate between 0 and 1' };
    }
  }
  // Optional optimistic concurrency: a stale expectedUpdatedAt throws a 409
  // CONFIG_CONFLICT and writes nothing (see utils/configConcurrency.js).
  const expected = parseExpectedUpdatedAt(expectedUpdatedAt);
  const saved = await writeSingleton(prisma.cancellationPolicySetting, {
    create: { tiers, updatedBy },
    update: { tiers, updatedBy },
    expected,
  });
  // Evict after the write commits. evict() also detaches any in-flight read
  // that started before the write so it cannot repopulate the old tiers.
  policyCache.evict(POLICY_CACHE_KEY);
  return { tiers: saved.tiers, updatedAt: saved.updatedAt };
}

async function cancellationRefundRate(hoursUntil) {
  const { tiers } = await policyCache.get(POLICY_CACHE_KEY, getCancellationPolicy);
  for (const tier of tiers) {
    if (tier.maxHoursNotice === null || hoursUntil < tier.maxHoursNotice) {
      return tier.blocked ? null : tier.refundRate;
    }
  }
  return null;
}

// `feedback` carries FR-14's optional {cancellationReason, nextVisitIntent}.
// Never validated as required and never allowed to fail the cancellation —
// the whole point of the prompt is that it's skippable (BRD PRD §7.3).
export async function cancelBooking(bookingId, customerId, feedback = {}) {
  try {
    // 1. Find booking
    let booking = normalizeBookingMoney(await prisma.booking.findUnique({
      where: { id: bookingId }
    }));

    if (!booking) {
      throw {
        status: 404,
        error: 'Booking not found'
      };
    }

    // 2. Verify booking belongs to customer
    if (booking.customerId !== customerId) {
      throw {
        status: 403,
        error: 'Forbidden'
      };
    }

    // 2a. A booking stuck at `pending` (see reconcileStalePendingBooking) can
    // be safely cancelled as long as we know whether the customer was charged.
    // For stale pending bookings, check; for fresh ones, we assume they'll
    // resolve normally (partner will confirm or customer's wallet will reject).
    if (booking.status === 'pending' && isStalePending(booking)) {
      const reconciled = await reconcileStalePendingBooking(booking);
      if (!reconciled) {
        // Released: never charged (or already resolved) — nothing to cancel.
        throw { status: 404, error: 'Booking no longer exists' };
      }
      booking = reconciled;
      if (booking.status === 'pending') {
        // Still genuinely in flight (not stale yet) — not stuck, just early.
        throw { status: 400, error: 'This booking is still being processed — try again in a moment' };
      }
    }

    // 2b. Tiered cancellation window for confirmed bookings: blocked inside
    // 1 hour of the slot; otherwise the refund rate depends on how much notice
    // was given. For pending bookings (not yet confirmed by gym), allow
    // cancellation anytime with full refund since gym hasn't committed resources.
    let refundRate = 1.0;
    let hoursUntil;
    if (booking.status === 'confirmed') {
      hoursUntil = hoursUntilSlot(booking.date, booking.startTime);
      refundRate = await cancellationRefundRate(hoursUntil);
      if (refundRate === null) {
        throw { status: 400, error: 'Bookings cannot be cancelled within 1 hour of the session' };
      }
    }

    // 3-4. Atomically flip (pending|confirmed) -> cancelled first, gating the
    // refund on this single conditional update succeeding. Previously the wallet
    // credit ran BEFORE this status flip: if the process crashed in between,
    // the booking was left `confirmed` but already refunded, and since
    // `status === 'confirmed'` was the only guard elsewhere, it could later
    // be completed (crediting the partner too) or cancelled again (a second
    // customer credit). `updateMany` + `count === 1` makes a concurrent
    // second cancel attempt no-op instead of double-crediting.
    // Nothing is owed for a subscription-covered booking: the customer paid
    // for the plan, not this session, so `amount` is the slot's list price.
    // Returning amount * rate here used to tell them "₹299 refunded" for a
    // refund that never happened.
    const refundAmount = booking.subscriptionId || booking.coverage
      ? 0
      : Math.round(booking.amount * refundRate * 100) / 100;

    const { count } = await prisma.booking.updateMany({
      where: { id: bookingId, customerId, status: { in: ['pending', 'confirmed'] } },
      data: {
        status: 'cancelled',
        // Recorded with the flip, so the settlement sweep can always find a
        // refund that is owed even if this process dies before crediting it.
        ...(refundAmount > 0 ? { refundDueAmount: refundAmount } : {}),
        // Written in the same conditional update as the status flip, so a
        // reason can never be recorded against a booking that wasn't
        // actually cancelled by this call.
        ...(feedback.cancellationReason ? { cancellationReason: feedback.cancellationReason } : {}),
        ...(feedback.nextVisitIntent ? { nextVisitIntent: feedback.nextVisitIntent } : {}),
      },
    });
    if (count !== 1) {
      throw {
        status: 400,
        error: 'Booking cannot be cancelled'
      };
    }

    // 5. Refund — only reached once the status flip has already committed.
    // A failed credit is no longer a dead end: the booking already carries
    // refundDueAmount, and retryOwedRefunds (the hourly settlement sweep)
    // credits it under the same idempotency key. The cancellation itself
    // succeeded, so the customer is told that - with the refund marked as on
    // its way - rather than a "could not cancel" for a booking that is gone.
    let refundPending = false;
    if (refundAmount > 0) {
      refundPending = !(await creditOwedRefund({ id: bookingId, customerId, refundDueAmount: refundAmount }, refundRate));
    }

    const updatedBooking = {
      ...booking,
      status: 'cancelled',
      refundAmount,
      refundRate,
      refundPending,
      cancellationReason: feedback.cancellationReason ?? null,
      nextVisitIntent: feedback.nextVisitIntent ?? null,
    };

    // The gym city is analytics-only. On a cache hit it is read synchronously
    // (event emitted inline, as before); on a miss the gym-service lookup runs
    // in the background so the customer's cancel response never waits on it.
    const emitCancelled = (city) => track('booking_cancelled', customerId, {
      booking_id: booking.id, gym_id: booking.gymId, amount: booking.amount, date: booking.date,
      refund_rate: refundRate, refund_amount: refundAmount, hours_until_slot: hoursUntil,
      city,
      // FR-14: null here is meaningful data too (the customer skipped the
      // prompt), which is why these are always emitted rather than omitted.
      cancellation_reason: feedback.cancellationReason ?? null,
      next_visit_intent: feedback.nextVisitIntent ?? null,
    });
    const cachedCity = gymCityCache.get(booking.gymId);
    if (cachedCity && cachedCity.expiresAt > Date.now()) {
      emitCancelled(cachedCity.city);
    } else {
      getGymCity(booking.gymId).then(emitCancelled).catch(error => warnFailure('booking_telemetry_failed', error));
    }

    notifyCustomer(customerId, {
      title: 'Booking cancelled',
      body: refundAmount === 0
        ? `Your session on ${booking.date} was cancelled.`
        : refundPending
          ? `Your session on ${booking.date} was cancelled. Your ₹${refundAmount} refund is on its way to your wallet.`
          : `Your session on ${booking.date} was cancelled. ₹${refundAmount} (${Math.round(refundRate * 100)}%) refunded to your wallet.`,
      data: { type: 'booking_cancelled', bookingId: booking.id, date: booking.date },
    }).catch(error => warnFailure('booking_notification_failed', error));

    // 6. Return updated booking
    return updatedBooking;
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

// The gym cancels a session - it has to close, a trainer is out, the slot was
// double-sold offline. Until this existed only the customer could cancel, so
// the gym's only option was to let the customer turn up to a locked door.
//
// Always a full refund (the customer did nothing wrong, so no tier applies),
// any notice period, and never once attendance has been verified - a session
// that has started is the gym's to complete, not to cancel. Same claim and
// refund machinery as the customer path: status flip with refundDueAmount
// first, then the idempotent credit, retried by the settlement sweep if it
// fails.
export async function cancelBookingByGym(bookingId, gymId, partnerId, { reason } = {}) {
  try {
    const booking = normalizeBookingMoney(await prisma.booking.findUnique({ where: { id: bookingId } }));
    if (!booking) throw { status: 404, error: 'Booking not found' };
    if (booking.gymId !== gymId) throw { status: 403, error: 'Forbidden' };

    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }
    if (!gym || gym.partnerId !== partnerId) throw { status: 403, error: 'Forbidden' };

    if (!['pending', 'confirmed'].includes(booking.status)) {
      throw {
        status: 400,
        error: booking.status === 'cancelled'
          ? 'This booking is already cancelled'
          : 'A session that has started or finished cannot be cancelled',
      };
    }

    const note = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    const refundAmount = booking.subscriptionId || booking.coverage ? 0 : booking.amount;

    const { count } = await prisma.booking.updateMany({
      where: { id: bookingId, gymId, status: { in: ['pending', 'confirmed'] } },
      data: {
        status: 'cancelled',
        cancelledByGymAt: new Date(),
        gymCancelReason: note || null,
        ...(refundAmount > 0 ? { refundDueAmount: refundAmount } : {}),
      },
    });
    if (count !== 1) throw { status: 400, error: 'Booking cannot be cancelled' };

    let refundPending = false;
    if (refundAmount > 0) {
      refundPending = !(await creditOwedRefund({ id: bookingId, customerId: booking.customerId, refundDueAmount: refundAmount }, 1));
    }

    track('booking_cancelled', booking.customerId, {
      booking_id: booking.id, gym_id: gymId, amount: booking.amount, date: booking.date,
      refund_rate: 1, refund_amount: refundAmount, cancelled_by: 'gym', city: gym.city,
    });

    const when = `${booking.date} at ${formatSlotTime(booking.startTime)}`;
    notifyCustomer(booking.customerId, {
      title: `${gym.name || 'Your gym'} cancelled your session`,
      body: [
        `Your session on ${when} was cancelled by the gym${note ? `: ${note}` : '.'}`,
        refundAmount > 0
          ? (refundPending
            ? `Your full ₹${refundAmount} refund is on its way to your wallet.`
            : `₹${refundAmount} has been refunded to your wallet.`)
          : null,
      ].filter(Boolean).join(' '),
      data: { type: 'booking_cancelled', bookingId: booking.id, date: booking.date },
    }).catch(error => warnFailure('booking_notification_failed', error));

    return { ...booking, status: 'cancelled', refundAmount, refundPending, gymCancelReason: note || null };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Credits a cancelled booking's owed refund and stamps refundedAt. Keyed on
// the booking, so the cancel path and every retry by the sweep credit it once.
// Never throws; returns whether the refund is now settled.
async function creditOwedRefund(booking, refundRate = null) {
  const amount = Number(booking.refundDueAmount);
  try {
    await axios.post(`${WALLET_SERVICE_URL}/${booking.customerId}/credit`, {
      amount,
      description: refundRate != null
        ? `Booking cancellation refund (${Math.round(refundRate * 100)}%)`
        : 'Booking cancellation refund',
      idempotencyKey: `booking-refund-${booking.id}`,
    }, await internalHeadersFor(WALLET_SERVICE_URL));
  } catch (err) {
    console.error('Refund failed for cancelled booking', booking.id, err.message);
    return false;
  }
  await prisma.booking.update({ where: { id: booking.id }, data: { refundedAt: new Date() } })
    .catch((err) => console.error('refundedAt stamp failed for booking', booking.id, err.message));
  return true;
}

// Retries every cancellation refund that is owed but not yet credited. Run by
// the hourly settlement sweep (POST /internal/auto-complete) alongside
// auto-completion. Safe to run any number of times: the credit is keyed on
// booking-refund-<id>, so a refund whose stamp was lost is not paid twice.
export async function retryOwedRefunds() {
  const owed = await prisma.booking.findMany({
    where: { status: 'cancelled', refundDueAmount: { not: null }, refundedAt: null },
    orderBy: { id: 'asc' },
    take: 200,
  });
  let refunded = 0;
  for (const booking of owed) {
    if (await creditOwedRefund(booking)) refunded++;
  }
  return { owed: owed.length, refunded };
}

// Credit the partner wallet with the booking's payout key. Legacy payouts
// stamp here and return false on failure. Network payouts share a stamp
// and failure telemetry with the bank channel.
async function creditBookingPayout({ id, gymId, partnerId, amount, coverage, payoutTiming }) {
  if (!partnerId) return false;
  try {
    const options = await internalHeadersFor(WALLET_SERVICE_URL);
    if (coverage) options.timeout = MEMBERSHIP_PAYOUT_TIMEOUT_MS;
    await axios.post(`${WALLET_SERVICE_URL}/${partnerId}/credit`, {
      amount,
      description: coverage ? 'Network visit payout' : 'Gym session payout',
      userType: 'partner',
      gymId,
      // One payout per session, whichever path completed it. The status flip
      // is already race-guarded; this makes a retried credit safe too.
      idempotencyKey: payoutTiming === 'checkin' ? `checkin-payout-${id}` : `booking-payout-${id}`,
    }, options);
  } catch (err) {
    if (coverage) throw err;
    console.error('Partner payout failed for booking', id, err.message);
    return false;
  }
  // Network wallet and bank payouts share the same conditional stamp.
  if (coverage) return true;
  await prisma.booking.update({ where: { id }, data: { payoutCreditedAt: new Date() } })
    .catch((err) => console.error('payoutCreditedAt stamp failed for booking', id, err.message));
  return true;
}

async function settleMembershipVisitPayout(booking) {
  if (booking.payoutCreditedAt) return true;
  const { id, gymId, customerId, payoutPartnerId: partnerId } = booking;
  const amount = Number(booking.payoutAmount);
  const channel = booking.isAttendanceSaas ? 'bank' : 'wallet';
  const eventProps = { gym_id: gymId, amount_paise: Math.round(amount * 100), channel };
  try {
    if (!partnerId || !Number.isFinite(amount) || amount <= 0) throw new Error('Missing payout recipient or amount');
    if (channel === 'bank') {
      await axios.post(`${WALLET_SERVICE_URL}/internal/bank-settlements/record`, {
        partnerId, gymId, bookingId: id, amount,
        entitlementId: booking.entitlementId, addonBalanceId: booking.addonBalanceId,
      }, { ...(await internalHeadersFor(WALLET_SERVICE_URL)), timeout: MEMBERSHIP_PAYOUT_TIMEOUT_MS });
    } else {
      await creditBookingPayout({ id, gymId, partnerId, amount, coverage: booking.coverage, payoutTiming: booking.payoutTiming });
    }
    const { count } = await prisma.booking.updateMany({
      where: { id, payoutCreditedAt: null }, data: { payoutCreditedAt: new Date() },
    });
    if (count) trackMembershipEvent(() => track('membership_visit_payout_credited', customerId, eventProps));
    return true;
  } catch (err) {
    console.error('Network visit payout failed for booking', id, err.message);
    trackMembershipEvent(() => track('membership_visit_payout_failed', customerId, eventProps));
    return false;
  }
}

function membershipCheckinPayoutData(booking, partnerId) {
  return { payoutTiming: 'checkin', payoutAmount: booking.partnerShare, payoutPartnerId: partnerId };
}

async function settleMembershipCheckin(booking, { recorded = false } = {}) {
  if (!booking.coverage || !booking.attendedAt) return;
  if (recorded) {
    trackMembershipEvent(() => track('membership_visit_checked_in', booking.customerId, {
      gym_id: booking.gymId, covered_by: booking.coverage,
    }));
  }
  if (booking.payoutTiming === 'checkin' && !booking.payoutCreditedAt) {
    await settleMembershipVisitPayout(booking);
  }
}

export async function reverseCheckinPayout(bookingId) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw { status: 404, error: 'Booking not found' };
  if (!booking.coverage || booking.payoutTiming !== 'checkin' || !booking.payoutCreditedAt) {
    throw { status: 409, error: 'This booking has no settled check-in payout' };
  }
  if (booking.payoutReversedAt) return { reversedAt: booking.payoutReversedAt };

  const idempotencyKey = `checkin-payout-reversal-${bookingId}`;
  const amount = Number(booking.payoutAmount);
  const channel = booking.isAttendanceSaas ? 'bank' : 'wallet';
  try {
    if (channel === 'bank') {
      await axios.post(`${WALLET_SERVICE_URL}/internal/bank-settlements/reverse`, {
        bookingId,
      }, await internalHeadersFor(WALLET_SERVICE_URL));
    } else {
      await axios.post(`${WALLET_SERVICE_URL}/${booking.payoutPartnerId}/debit`, {
        amount, description: 'Network visit payout reversal', gymId: booking.gymId, idempotencyKey, allowNegative: true,
      }, await internalHeadersFor(WALLET_SERVICE_URL));
    }
  } catch (err) {
    if (channel === 'bank' && err.response?.status === 409) {
      throw { status: 409, error: 'This bank settlement has already been transferred' };
    }
    console.error('Network visit payout reversal failed for booking', bookingId, err.message);
    throw { status: 502, error: 'Could not reverse this check-in payout. Please try again.' };
  }
  const reversedAt = new Date();
  const { count } = await prisma.booking.updateMany({
    where: { id: bookingId, payoutReversedAt: null }, data: { payoutReversedAt: reversedAt },
  });
  if (!count) {
    const current = await prisma.booking.findUnique({ where: { id: bookingId } });
    return { reversedAt: current.payoutReversedAt };
  }
  trackMembershipEvent(() => track('membership_visit_payout_reversed', booking.customerId, {
    gym_id: booking.gymId, amount_paise: Math.round(amount * 100), channel,
  }));
  return { reversedAt };
}

// The hourly sweep retries both check-in and completion payouts using the
// original wallet key or bank ledger receipt.
export async function retryOwedPayouts() {
  const owed = await prisma.booking.findMany({
    where: {
      OR: [{ status: 'completed' }, { payoutTiming: 'checkin', attendedAt: { not: null } }],
      payoutAmount: { not: null }, payoutCreditedAt: null,
    },
    orderBy: { id: 'asc' },
    take: 200,
  });
  const gyms = new Map();
  let paid = 0;
  for (const booking of owed) {
    if (booking.coverage) {
      if (await settleMembershipVisitPayout(booking)) paid++;
      continue;
    }
    let partnerId = null;
    try {
      if (!gyms.has(booking.gymId)) {
        const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${booking.gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
        gyms.set(booking.gymId, gymRes.data?.data || gymRes.data);
      }
      partnerId = gyms.get(booking.gymId)?.partnerId ?? null;
    } catch (err) {
      // Gym-service hiccup — leave the payout owed and pick it up next run.
      console.error('payout retry gym lookup failed for booking', booking.id, err.message);
      continue;
    }
    const amount = Number(booking.payoutAmount);
    if (!partnerId || !Number.isFinite(amount) || amount < 0) continue;
    // A failed bank-ledger record must retry the bank route, never credit
    // the in-app wallet. Zero-share bookings only need a settlement stamp.
    if (amount === 0 || (booking.subscriptionId && booking.isAttendanceSaas && booking.partnerShare != null)) {
      try {
        if (amount > 0) {
          await axios.post(`${WALLET_SERVICE_URL}/internal/bank-settlements/record`, {
            partnerId, gymId: booking.gymId, bookingId: booking.id,
            subscriptionId: booking.subscriptionId, amount,
          }, await internalHeadersFor(WALLET_SERVICE_URL));
        }
        await prisma.booking.update({ where: { id: booking.id }, data: { payoutCreditedAt: new Date() } });
        paid++;
      } catch (err) {
        console.error('Partner bank settlement retry failed for booking', booking.id, err.message);
      }
    } else if (await creditBookingPayout({ id: booking.id, gymId: booking.gymId, partnerId, amount })) {
      paid++;
    }
  }
  return { owed: owed.length, paid };
}

// Everything that follows a booking flipping to 'completed': the partner's
// money, the referral bonus, the funnel event and the customer's push. Shared
// by the partner's own "complete" tap and the auto-complete sweep, so a session
// the sweep finishes pays out exactly as one the partner finished by hand.
// Every step is best-effort and never throws - the status flip has already
// committed, and a failed side effect is logged for follow-up, not rolled back.
async function settleCompletedBooking({ booking, updatedBooking, gym, gymId, completedBy = 'partner' }) {
  const bookingId = booking.id;

  // 7. Credit partner wallet — best-effort, never blocks completion.
  // partnerShare is null for bookings created before this field existed —
  // fall back to the full amount for those rather than paying out `null`.
  // Skipped ONLY for a subscription booking whose commission fields came
  // back null from bookingCommissionFields — that happens exclusively for
  // legacy "upfront" subscriptions, where the partner was already paid the
  // full plan share in one shot at purchase (see purchaseSubscriptionWithWallet's
  // payoutModel branch); crediting again here would pay them twice for the
  // same subscription. Current "perVisit" subscriptions DO have a real
  // (non-null) partnerShare snapshotted at booking-creation time — those
  // pay out here exactly like a normal paid booking.
  const payoutOwed = booking.partnerShare ?? booking.amount;
  const skipPayout = booking.subscriptionId && booking.partnerShare == null;
  // Attendance-SaaS subscription visit: this partner share is settled
  // directly to the partner's bank account by admin, never credited to
  // their in-app wallet (see PartnerBankSettlement in wallet-service).
  // Everything else — one-off marketplace bookings, and subscriptions at
  // an opted-out gym — keeps crediting the wallet exactly as before.
  const isSaasBankSettlement = booking.subscriptionId && booking.isAttendanceSaas && booking.partnerShare != null;
  if (updatedBooking.coverage) {
    // QR attendance owns its payout even when the credit or stamp needs to
    // be retried. Completion keys are reserved for manual attendance.
    if (updatedBooking.payoutTiming !== 'checkin' && !updatedBooking.payoutCreditedAt) {
      await settleMembershipVisitPayout(updatedBooking);
    }
  } else if (isSaasBankSettlement) {
    try {
      if (gym.partnerId) {
        await axios.post(`${WALLET_SERVICE_URL}/internal/bank-settlements/record`, {
          partnerId: gym.partnerId,
          gymId,
          bookingId,
          subscriptionId: booking.subscriptionId,
          amount: payoutOwed,
        }, await internalHeadersFor(WALLET_SERVICE_URL));
        // Not owed through the wallet path — mark settled so retryOwedPayouts
        // never chases it. (The bank ledger has its own admin reconciliation.)
        await prisma.booking.update({ where: { id: bookingId }, data: { payoutCreditedAt: new Date() } })
          .catch((err) => console.error('payoutCreditedAt stamp failed for booking', bookingId, err.message));
      }
    } catch (payoutErr) {
      console.error('Partner bank settlement record failed for booking', bookingId, payoutErr.message);
    }
  } else if (!skipPayout) {
    // Given to creditBookingPayout, which stamps payoutCreditedAt on success so
    // the sweep can retry exactly the bookings whose credit failed.
    await creditBookingPayout({ id: bookingId, gymId, partnerId: gym.partnerId, amount: payoutOwed });
  }

  // 7b. Referral bonus — ₹50 to both sides, but only on this customer's
  // very first completed booking (never re-fires on later sessions) and
  // only if they were referred. Same fire-and-forget, error-logged-not-
  // thrown pattern as the partner payout above. Since B4 the two credits
  // live behind wallet's POST /internal/referrals/credit — the single
  // writer of referral-credit-* keys, which also enforces the monthly
  // referrer cap and writes the `bonus` transaction type atomically; the
  // old two-call shape here is now a 400 on wallet's generic credit route.
  try {
    // Identified by "earliest-booked (lowest id) session that is now
    // completed", not a count — a plain count of completed bookings taken
    // after this row's own status flip can read as 2 on BOTH sides of a
    // customer's first two sessions completing at nearly the same instant
    // (each sees the other's already-committed row too), so neither would
    // fire. Only one booking can ever be the minimum id among currently-
    // completed rows, so at most one concurrent completion can match this
    // check — race-safe without needing a transaction.
    const firstCompleted = await prisma.booking.findFirst({
      where: { customerId: booking.customerId, status: 'completed' },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (firstCompleted?.id === booking.id) {
      const profileRes = await axios.get(`${AUTH_SERVICE_URL}/internal/${booking.customerId}`, await internalHeadersFor(AUTH_SERVICE_URL));
      const referredByUserId = profileRes.data?.referredByUserId;
      if (referredByUserId) {
        // Idempotent on wallet's side (the friend-side key dedupes a
        // retried call), and capped/already_credited are both legitimate
        // outcomes, not failures — only fire the analytics event when this
        // call actually moved money ('credited' pays both sides, 'capped'
        // still pays the friend when the referrer is over the monthly cap).
        const res = await axios.post(`${WALLET_SERVICE_URL}/internal/referrals/credit`, {
          referrerId: referredByUserId,
          friendId: booking.customerId,
          trigger: 'first_booking',
        }, await internalHeadersFor(WALLET_SERVICE_URL));
        const status = res.data?.data?.status;
        if (status === 'credited' || status === 'capped') {
          track('referral_credited', booking.customerId, {
            booking_id: booking.id, referrer_id: referredByUserId,
          });
        }
      }
    }
  } catch (referralErr) {
    console.error('Referral credit failed for booking', bookingId, referralErr.message);
  }

  // Fulfillment funnel: the session actually happened (partner verified at the gym).
  track('booking_completed', booking.customerId, {
    booking_id: booking.id, gym_id: gymId, amount: booking.amount, date: booking.date,
    commission_pct: booking.commissionPct, partner_share: booking.partnerShare,
    attendance_method: updatedBooking.attendanceMethod, city: gym.city,
    completed_by: completedBy,
  });

  notifyCustomer(booking.customerId, {
    title: 'Session completed',
    body: `Your session on ${booking.date} is marked complete. See you next time!`,
    data: { type: 'booking_completed', bookingId: booking.id, date: booking.date },
  }).catch(error => warnFailure('booking_notification_failed', error));
}

export async function completeBooking(bookingId, gymId, partnerId, { override = false, overrideReason } = {}) {
  try {
    // 1. Find booking
    const booking = normalizeBookingMoney(await prisma.booking.findUnique({
      where: { id: bookingId }
    }));

    if (!booking) {
      throw {
        status: 404,
        error: 'Booking not found'
      };
    }

    // 2. Verify booking belongs to gym
    if (booking.gymId !== gymId) {
      throw {
        status: 403,
        error: 'Forbidden'
      };
    }

    // 3. Verify status allows completion — 'started' is the normal case
    // (attendance already verified by verifyAttendance/selfCheckIn); a
    // still-'confirmed' booking is only completable via an explicit
    // override (see step 5a) since no scan/self-check-in ever happened.
    if (booking.status !== 'confirmed' && booking.status !== 'started') {
      throw {
        status: 400,
        error: 'Booking cannot be completed'
      };
    }

    // 4. A session can only be completed on its own date — stops a scanned/forged
    //    booking ID from being marked complete on the wrong day.
    const todayString = todayDateStringIST();
    if (booking.date !== todayString) {
      throw {
        status: 400,
        error: 'This session is not scheduled for today'
      };
    }

    // 5. Verify partner owns this gym (fetch gym once — reused for payout)
    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }
    if (!gym || gym.partnerId !== partnerId) {
      throw { status: 403, error: 'Forbidden' };
    }

    // 5a. Require verified attendance before payout — a scan via
    // verifyAttendance is the real "this session happened" signal; without
    // it (or an explicit partner override, e.g. the customer's phone died)
    // this would just be the old unenforced complete-without-checking-in
    // behavior this feature exists to close.
    if (!booking.attendedAt && !override) {
      throw {
        status: 400,
        error: "Attendance must be verified — scan the customer's QR code before completing this booking",
      };
    }

    const attendanceData = booking.attendedAt
      ? {}
      : {
          attendedAt: new Date(),
          attendanceMethod: 'manual_override',
          attendanceVerifiedBy: partnerId,
          attendanceOverrideReason: overrideReason || null,
        };

    // 6. Update status to 'completed' — conditioned on the status still being
    // 'confirmed' so two concurrent completion requests (double-tap, two
    // devices) can't both pass the check above and both trigger a payout;
    // only one update actually matches and the loser sees count === 0.
    // payoutAmount is stamped in the same update (null when nothing is owed by
    // the wallet path: an "upfront" subscription with partnerShare null) so a
    // failed credit leaves a durable "owed but unpaid" row for retryOwedPayouts.
    const payoutOwed = booking.subscriptionId && booking.partnerShare == null
      ? null
      : (booking.partnerShare ?? booking.amount);
    const { count } = await prisma.booking.updateMany({
      where: {
        id: bookingId, status: { in: ['confirmed', 'started'] },
        ...(booking.coverage && !booking.attendedAt ? { attendedAt: null } : {}),
      },
      data: {
        status: 'completed', ...attendanceData, payoutAmount: payoutOwed,
        ...(booking.coverage && booking.payoutTiming !== 'checkin' && !booking.payoutPartnerId
          ? { payoutPartnerId: gym.partnerId } : {}),
      },
    });
    if (count === 0) {
      throw { status: 400, error: 'Booking cannot be completed' };
    }
    const updatedBooking = normalizeBookingMoney(await prisma.booking.findUnique({ where: { id: bookingId } }));

    // Only fires on the manual-override branch above — if attendedAt was
    // already set (a real verifyAttendance/selfCheckIn scan happened
    // earlier), that scan already emitted this exact signal once; firing
    // again here would double-count the attendance event and the badge check.
    if (!booking.attendedAt) {
      await emitAttendanceSignals({
        customerId: booking.customerId, bookingId: booking.id, gymId, city: gym?.city, source: 'manual_override',
        attendanceMethod: updatedBooking.attendanceMethod, attendedAt: updatedBooking.attendedAt,
      });
      // Attendance was just recorded for the first time here (not by a
      // scan) — same GymLink.firstVerifiedCheckinAt ping as the scans send.
      pingGymLinkCheckedIn(booking.customerId, gymId);
    }

    await settleCompletedBooking({ booking, updatedBooking, gym, gymId });

    return { ...updatedBooking, locationVerified: booking.locationVerified ?? false };
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

// How long after a slot ends before the sweep completes it. Gives the partner
// the first chance to tap "complete" themselves, and absorbs a session that
// ran over its booked end time.
export const AUTO_COMPLETE_GRACE_MS = 60 * 60000;
const AUTO_COMPLETE_BATCH = 200;

// A session the sweep may finish: attendance was verified (a QR scan or a
// geofenced self check-in moved it to 'started') and the slot ended more than
// the grace period ago. A still-'confirmed' booking is never auto-completed -
// nobody proved the customer turned up, so paying the partner for it would be
// paying for a no-show.
export function isDueForAutoComplete(booking, nowMs = Date.now(), graceMs = AUTO_COMPLETE_GRACE_MS) {
  return booking.status === 'started'
    && booking.attendedAt != null
    && sessionEndedBefore(booking.date, booking.endTime, graceMs, nowMs);
}

// Completes every verified session whose slot is over, so a partner who
// forgets to tap "complete" still gets paid, the customer's first-session
// referral bonus still fires, and the customer still hears it was logged.
//
// Without this a 'started' booking not completed on its own day was stuck for
// good: completeBooking only accepts today's sessions, so after midnight there
// was no path to pay it out at all.
//
// Driven by .github/workflows/auto-complete-sessions.yml through
// POST /internal/auto-complete, for the same reason as every other sweep here:
// Cloud Run gives a setInterval no CPU between requests. Safe to run twice -
// each row is claimed with a status-conditioned updateMany, so overlapping
// runs (or a partner tapping at the same moment) complete it once, and the
// payout carries an idempotency key on top.
export async function autoCompleteEndedSessions({ nowMs = Date.now() } = {}) {
  const today = todayDateStringIST();
  const candidates = (await prisma.booking.findMany({
    where: { status: 'started', attendedAt: { not: null }, date: { lte: today } },
    // Oldest session first ('YYYY-MM-DD' and 'HH:MM' sort as strings), so
    // still-running sessions sit at the end of the batch and can never crowd
    // out ones that are due.
    orderBy: [{ date: 'asc' }, { endTime: 'asc' }],
    take: AUTO_COMPLETE_BATCH,
  })).map(normalizeBookingMoney);
  const due = candidates.filter((b) => isDueForAutoComplete(b, nowMs));

  const gyms = new Map();
  const failures = [];
  let completed = 0;

  for (const booking of due) {
    try {
      if (!gyms.has(booking.gymId)) {
        const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${booking.gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
        gyms.set(booking.gymId, gymRes.data?.data || gymRes.data);
      }
      const gym = gyms.get(booking.gymId);
      if (!gym) throw new Error('gym not found');

      const payoutOwed = booking.subscriptionId && booking.partnerShare == null
        ? null
        : (booking.partnerShare ?? booking.amount);
      const { count } = await prisma.booking.updateMany({
        where: { id: booking.id, status: 'started' },
        data: {
          status: 'completed', payoutAmount: payoutOwed,
          ...(booking.coverage && booking.payoutTiming !== 'checkin' && !booking.payoutPartnerId
            ? { payoutPartnerId: gym.partnerId } : {}),
        },
      });
      if (count === 0) continue; // completed or cancelled by someone else meanwhile

      const updatedBooking = normalizeBookingMoney(await prisma.booking.findUnique({ where: { id: booking.id } }));
      await settleCompletedBooking({ booking, updatedBooking, gym, gymId: booking.gymId, completedBy: 'auto' });
      completed++;
    } catch (err) {
      // Per-booking and best-effort: one gym-service hiccup must not strand
      // every other partner's payout. The row stays 'started', so the next run
      // picks it up again.
      console.error('autoComplete failed for booking', booking.id, err?.message);
      failures.push({ bookingId: booking.id, error: err?.message || 'unknown' });
    }
  }

  return { scanned: candidates.length, due: due.length, completed, failures };
}

// The reminder window: a confirmed session starting between 30 minutes and 2
// hours from now. The sweep runs hourly, so every session falls inside the
// window on exactly one run - early enough to leave home, late enough to be
// remembered. Under 30 minutes a reminder is noise; the customer is either on
// the way or not coming.
export const REMINDER_MIN_LEAD_MS = 30 * 60000;
export const REMINDER_MAX_LEAD_MS = 120 * 60000;

export function isDueForReminder(booking, nowMs = Date.now()) {
  if (booking.status !== 'confirmed' || booking.reminderSentAt != null) return false;
  const lead = msUntilSlot(booking.date, booking.startTime, nowMs);
  return lead >= REMINDER_MIN_LEAD_MS && lead <= REMINDER_MAX_LEAD_MS;
}

// "Your session at Iron Temple starts at 6:00 PM" - the cheapest no-show
// reduction there is. Driven hourly by .github/workflows/send-session-reminders.yml
// via POST /internal/session-reminders.
//
// Each booking is claimed (reminderSentAt stamped through a null-conditioned
// updateMany) BEFORE the push goes out, so overlapping or retried runs can
// never remind twice. The trade is deliberate: a push that fails after the
// claim is not retried, and one missed reminder beats a duplicate.
export async function sendSessionReminders({ nowMs = Date.now() } = {}) {
  const today = todayDateStringIST(nowMs);
  const todayMs = new Date(`${today}T00:00:00+05:30`).getTime();
  const tomorrowMs = todayMs + 24 * 60 * 60 * 1000;
  const tomorrow = new Date(tomorrowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
  // Today and tomorrow cover every slot up to 2h ahead, including just after
  // midnight IST.
  const candidates = await prisma.booking.findMany({
    where: { status: 'confirmed', reminderSentAt: null, date: { in: [today, tomorrow] } },
    orderBy: { id: 'asc' },
    take: 500,
  });
  const due = candidates.filter((b) => isDueForReminder(b, nowMs));

  const gymNames = new Map();
  const failures = [];
  let sent = 0;

  for (const booking of due) {
    try {
      const { count } = await prisma.booking.updateMany({
        where: { id: booking.id, status: 'confirmed', reminderSentAt: null },
        data: { reminderSentAt: new Date(nowMs) },
      });
      if (count === 0) continue;

      if (!gymNames.has(booking.gymId)) {
        // The name makes the push; without it the reminder still goes out.
        let name = null;
        try {
          const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${booking.gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
          name = (gymRes.data?.data || gymRes.data)?.name || null;
        } catch (_) { /* fall through to the nameless copy */ }
        gymNames.set(booking.gymId, name);
      }
      const gymName = gymNames.get(booking.gymId);
      const at = formatSlotTime(booking.startTime);

      await notifyCustomer(booking.customerId, {
        title: 'Your session is coming up',
        body: gymName
          ? `${gymName} at ${at}. Your QR is ready in My sessions.`
          : `Your session starts at ${at}. Your QR is ready in My sessions.`,
        data: { type: 'booking_reminder', bookingId: booking.id, date: booking.date },
      });
      sent++;
    } catch (err) {
      console.error('session reminder failed for booking', booking.id, err?.message);
      failures.push({ bookingId: booking.id, error: err?.message || 'unknown' });
    }
  }

  return { scanned: candidates.length, due: due.length, sent, failures };
}

// Partner scans the customer's QR (a signed token, not a bare booking id —
// see qrToken.js) at the gym, or manually confirms attendance from
// partner-web (no camera there). This is the enforced "the session actually
// happened" signal completeBooking now requires. Idempotent: re-scanning an
// already-verified booking just returns its existing verification instead of
// erroring, since a camera can fire multiple detections for one physical scan.
export async function verifyAttendance(bookingId, gymId, partnerId, { qrToken, confirmSlotShift = false } = {}) {
  try {
    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw { status: 404, error: 'Booking not found' };
    if (booking.gymId !== gymId) throw { status: 403, error: 'Forbidden' };

    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }
    if (!gym || gym.partnerId !== partnerId) throw { status: 403, error: 'Forbidden' };

    if (booking.status === 'cancelled') throw { status: 400, error: 'Booking is cancelled' };
    if (booking.status === 'completed' && !booking.attendedAt) {
      // Shouldn't happen post-launch (completeBooking always sets attendedAt
      // now), but a booking completed before this feature shipped has no
      // attendance record to verify against.
      throw { status: 400, error: 'Booking is already completed' };
    }

    const todayString = todayDateStringIST();
    if (booking.date !== todayString) throw { status: 400, error: 'This session is not scheduled for today' };

    // Idempotency check runs before any window check — a camera can fire
    // multiple detections for one physical scan, and re-scanning an
    // already-verified booking must never fail just because the window has
    // since closed.
    if (booking.attendedAt) {
      await settleMembershipCheckin(booking);
      return {
        bookingId: booking.id,
        attendedAt: booking.attendedAt,
        attendanceMethod: booking.attendanceMethod,
        alreadyVerified: true,
        firstVisit: await firstVisitFlagForBooking(booking),
      };
    }

    if (booking.status !== 'confirmed') throw { status: 400, error: 'Booking cannot be checked in' };

    // A scan after the session's end time is simply too late — no
    // confirm-and-continue option, unlike the early case below.
    if (isSessionEnded(booking.date, booking.endTime)) {
      throw { status: 400, error: 'This session has already ended', code: 'SESSION_ENDED' };
    }

    let slotShift = null;
    if (isBeforeSessionWindow(booking.date, booking.startTime)) {
      const proposed = shiftedSlotForNow(booking.date, booking.startTime, booking.endTime);
      if (!confirmSlotShift) {
        const customerName = await fetchCustomerName(booking.customerId);
        throw {
          status: 409,
          error: 'This is a different slot time than expected.',
          code: 'SLOT_TIME_MISMATCH',
          confirmation: {
            customerName: customerName || 'This customer',
            currentStartTime: booking.startTime,
            currentEndTime: booking.endTime,
            newStartTime: proposed.newStartTime,
            newEndTime: proposed.newEndTime,
          },
        };
      }
      slotShift = proposed;
    }

    const manualMembershipVerify = !!booking.coverage && qrToken == null;
    if (!manualMembershipVerify && !verifyQrToken(qrToken, bookingId, gymId).valid) {
      throw { status: 400, error: 'This QR code could not be verified — please rescan.', code: 'INVALID_QR' };
    }
    const attendanceMethod = manualMembershipVerify ? 'manual_verify' : 'qr_scan';

    // updateMany + a status guard, not update() — the idempotency check
    // above read `booking` before this point, so two truly concurrent
    // verify calls for the same booking (retry storm, second device) could
    // otherwise both pass it and both write. Conditioning on status still
    // being 'confirmed' means only one wins; the attendanceWarning is
    // created inside the same interactive transaction so it's never
    // inserted for the losing side.
    const { count } = await prisma.$transaction(async (tx) => {
      const result = await tx.booking.updateMany({
        where: { id: bookingId, status: 'confirmed' },
        data: {
          status: 'started',
          attendedAt: new Date(),
          attendanceMethod,
          attendanceVerifiedBy: partnerId,
          ...(booking.coverage && !manualMembershipVerify ? membershipCheckinPayoutData(booking, partnerId) : {}),
          ...(slotShift
            ? { startTime: slotShift.newStartTime, endTime: slotShift.newEndTime, slotShiftWarning: true }
            : {}),
        },
      });
      if (result.count > 0 && slotShift) {
        await tx.attendanceWarning.create({
          data: {
            bookingId: booking.id,
            customerId: booking.customerId,
            gymId,
            date: booking.date,
            originalStartTime: booking.startTime,
            originalEndTime: booking.endTime,
            newStartTime: slotShift.newStartTime,
            newEndTime: slotShift.newEndTime,
          },
        });
      }
      return result;
    });

    if (count === 0) {
      // Lost the race to a concurrent verify call — return the winner's
      // now-committed state as already-verified rather than erroring, since
      // attendance IS recorded, just not by this particular request.
      const current = await prisma.booking.findUnique({ where: { id: bookingId } });
      await settleMembershipCheckin(current);
      return {
        bookingId: current.id,
        attendedAt: current.attendedAt,
        attendanceMethod: current.attendanceMethod,
        alreadyVerified: true,
        firstVisit: await firstVisitFlagForBooking(current),
      };
    }

    const updated = await prisma.booking.findUnique({ where: { id: bookingId } });
    await settleMembershipCheckin(updated, { recorded: true });

    // This booking was just marked attended — auth may need to flip the
    // customer's GymLink.firstVerifiedCheckinAt (roster visibility, B2).
    pingGymLinkCheckedIn(booking.customerId, gymId);

    track(slotShift ? 'attendance_slot_mismatch_confirmed' : 'attendance_verified', booking.customerId, {
      booking_id: booking.id, gym_id: gymId, method: attendanceMethod, city: gym.city,
    });
    await emitAttendanceSignals({
      customerId: booking.customerId, bookingId: booking.id, gymId, city: gym.city, source: 'partner_verified',
      attendanceMethod: updated.attendanceMethod, attendedAt: updated.attendedAt,
    });

    return {
      bookingId: updated.id,
      attendedAt: updated.attendedAt,
      attendanceMethod: updated.attendanceMethod,
      alreadyVerified: false,
      firstVisit: await firstVisitFlagForBooking(updated),
      ...(slotShift ? { slotShifted: true, newStartTime: slotShift.newStartTime, newEndTime: slotShift.newEndTime } : {}),
    };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Customer self-check-in via a static per-gym poster QR (a deeplink that
// just encodes gymId, not a specific booking — unlike verifyAttendance's
// per-booking QR). Finds whichever of the customer's own confirmed bookings
// at this gym is actually in-session right now, then gates on geofence
// instead of a partner's scan. Two distinct, client-branchable error codes
// (NO_ACTIVE_BOOKING / TOO_FAR) because the customer app shows meaningfully
// different UI for each (suggest booking a slot vs. "move closer and
// retry") — every other controller in this file uses a bare {error}
// string, but string-matching that in the client would be fragile, so this
// one deliberately carries a `code` alongside it.
export async function selfCheckIn(gymId, customerId, lat, lng, confirmEarly = false) {
  try {
    const todayString = todayDateStringIST();
    // Pull every one of today's bookings for this customer+gym regardless of
    // status, then classify — not just 'confirmed'. The old version only
    // ever looked at 'confirmed', which meant a booking that had *already
    // been checked in* (status flips to 'started' the moment that happens)
    // became invisible to a second lookup, and fell through to the same
    // generic "no booking at all" message as someone who never booked.
    const todaysBookings = await prisma.booking.findMany({
      where: { customerId, gymId, date: todayString, status: { in: ['pending', 'confirmed', 'started', 'completed'] } },
    });

    const activeConfirmed = todaysBookings.find(
      (b) => b.status === 'confirmed' && isSessionActiveNow(b.date, b.startTime, b.endTime)
    );
    // No time-window gate here — once checked in, "already verified" is the
    // right answer at any point in (or after) the session, not just while
    // isSessionActiveNow still holds.
    const alreadyStarted = todaysBookings.find((b) => b.status === 'started');
    // Too early for the normal window but still a real booking for today —
    // same confirm-and-shift-with-warning treatment verifyAttendance already
    // gives a partner's early QR scan, rather than the old hard "come back
    // later" with no way through. Only considered when there's nothing
    // already checkable, so an early booking never shadows a genuinely
    // active/started one.
    const early = !activeConfirmed && !alreadyStarted
      ? todaysBookings.find((b) => b.status === 'confirmed' && isBeforeSessionWindow(b.date, b.startTime))
      : null;
    const booking = activeConfirmed || alreadyStarted || early;

    if (!booking) {
      // Nothing is checkable right now — but do we have something to
      // explain, rather than just "you have no booking"?
      const pending = todaysBookings.find((b) => b.status === 'pending');
      if (pending) {
        throw {
          status: 404,
          error: "Your booking is still awaiting the gym's confirmation — check back shortly, or ask the front desk.",
          code: 'BOOKING_PENDING_CONFIRMATION',
        };
      }

      const completed = todaysBookings.find((b) => b.status === 'completed');
      if (completed) {
        throw {
          status: 404,
          error: "You've already completed this session.",
          code: 'SESSION_ALREADY_COMPLETED',
        };
      }

      const ended = todaysBookings.find(
        (b) => b.status === 'confirmed' && isSessionEnded(b.date, b.endTime)
      );
      if (ended) {
        throw {
          status: 404,
          error: 'This session has already ended.',
          code: 'SESSION_ENDED',
        };
      }

      throw {
        status: 404,
        error: "You don't have a session at this gym right now",
        code: 'NO_ACTIVE_BOOKING',
      };
    }

    if (booking.attendedAt) {
      await settleMembershipCheckin(booking);
      return {
        bookingId: booking.id,
        attendedAt: booking.attendedAt,
        attendanceMethod: booking.attendanceMethod,
        alreadyVerified: true,
      };
    }

    if (typeof lat !== 'number' || typeof lng !== 'number') {
      throw { status: 400, error: 'Location is required to check in', code: 'LOCATION_REQUIRED' };
    }

    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }

    const withinRange = gym?.lat && gym?.lng ? distanceMeters(lat, lng, gym.lat, gym.lng) <= 50 : false;
    if (!withinRange) {
      throw {
        status: 400,
        error: "You don't seem to be at the gym yet — move closer and try again",
        code: 'TOO_FAR',
      };
    }

    // Geofence passed above regardless of early/on-time — that's the "real
    // signal" this flow relies on (mirroring verifyAttendance's QR scan), so
    // it's required before even offering the early-checkin confirmation, not
    // just before committing it.
    let slotShift = null;
    if (booking === early) {
      const proposed = shiftedSlotForNow(booking.date, booking.startTime, booking.endTime);
      if (!confirmEarly) {
        throw {
          status: 409,
          error: `Check-in doesn't open until 15 minutes before your ${booking.startTime} session.`,
          code: 'EARLY_CHECKIN',
          confirmation: {
            currentStartTime: booking.startTime,
            currentEndTime: booking.endTime,
            newStartTime: proposed.newStartTime,
            newEndTime: proposed.newEndTime,
          },
        };
      }
      slotShift = proposed;
    }

    // attendanceVerifiedBy deliberately left null — that field means "which
    // partner recorded this"; self-check-in has no verifying partner, and
    // attendanceMethod='qr_geofence_self' already says who/how.
    const { updated, recorded } = await prisma.$transaction(async (tx) => {
      // Conditioned on still being 'confirmed'. The status was read before the
      // geofence and slot-shift checks; a cancel landing in between used to be
      // overwritten here, turning a cancelled-and-refunded booking into a
      // 'started' one that auto-complete would then pay the partner for.
      const { count } = await tx.booking.updateMany({
        where: { id: booking.id, status: 'confirmed' },
        data: {
          status: 'started',
          attendedAt: new Date(),
          attendanceMethod: 'qr_geofence_self',
          ...(booking.coverage ? membershipCheckinPayoutData(booking, gym.partnerId) : {}),
          ...(slotShift
            ? { startTime: slotShift.newStartTime, endTime: slotShift.newEndTime, slotShiftWarning: true }
            : {}),
        },
      });
      if (count === 0) {
        if (booking.coverage) {
          const current = await tx.booking.findUnique({ where: { id: booking.id } });
          if (current?.attendedAt) return { updated: current, recorded: false };
        }
        throw { status: 409, error: 'This booking was cancelled or already checked in' };
      }
      const result = await tx.booking.findUnique({ where: { id: booking.id } });
      if (slotShift) {
        await tx.attendanceWarning.create({
          data: {
            bookingId: booking.id,
            customerId,
            gymId,
            date: booking.date,
            originalStartTime: booking.startTime,
            originalEndTime: booking.endTime,
            newStartTime: slotShift.newStartTime,
            newEndTime: slotShift.newEndTime,
          },
        });
      }
      return { updated: result, recorded: true };
    });

    await settleMembershipCheckin(updated, { recorded });
    if (!recorded) {
      return {
        bookingId: updated.id, attendedAt: updated.attendedAt, attendanceMethod: updated.attendanceMethod,
        alreadyVerified: true,
      };
    }

    track(slotShift ? 'attendance_slot_mismatch_confirmed' : 'attendance_verified', customerId, {
      booking_id: booking.id, gym_id: gymId, method: 'qr_geofence_self', city: gym?.city ?? null,
    });

    await emitAttendanceSignals({
      customerId, bookingId: booking.id, gymId, city: gym?.city, source: 'self_checkin',
      attendanceMethod: updated.attendanceMethod, attendedAt: updated.attendedAt,
    });

    // This booking was just marked attended — auth may need to flip the
    // customer's GymLink.firstVerifiedCheckinAt (roster visibility, B2).
    pingGymLinkCheckedIn(customerId, gymId);

    return {
      bookingId: updated.id,
      attendedAt: updated.attendedAt,
      attendanceMethod: updated.attendanceMethod,
      alreadyVerified: false,
      ...(slotShift ? { slotShifted: true, newStartTime: slotShift.newStartTime, newEndTime: slotShift.newEndTime } : {}),
    };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

export async function requestCheckIn(bookingId, customerId, lat, lng) {
  try {
    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw { status: 404, error: 'Booking not found' };
    if (booking.customerId !== customerId) throw { status: 403, error: 'Forbidden' };
    if (booking.status !== 'confirmed') throw { status: 400, error: 'Booking is not confirmed' };
    const todayString = todayDateStringIST();
    if (booking.date !== todayString) throw { status: 400, error: 'This session is not scheduled for today' };

    let locationVerified = false;
    let gymCity = null;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${booking.gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      const gym = gymRes.data.data || gymRes.data;
      gymCity = gym.city ?? null;
      if (lat && lng && gym.lat && gym.lng) {
        locationVerified = distanceMeters(lat, lng, gym.lat, gym.lng) <= 300;
      }
    } catch (_) {
      // soft check — gym service failure does not block check-in
    }

    await prisma.booking.update({
      where: { id: bookingId },
      data: { checkinRequested: true, locationVerified },
    });

    track('checkin_requested', customerId, {
      booking_id: bookingId, gym_id: booking.gymId, location_verified: locationVerified, city: gymCity,
    });

    return { bookingId, locationVerified };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Legacy shape: just the (first page of) bookings as an array.
export async function getCustomerBookings(customerId, opts = {}) {
  return (await getCustomerBookingsPage(customerId, opts)).items;
}

// Cursor-paginated (see utils/pagination.js): createdAt desc with id desc as a
// tiebreaker, backed by the (customerId, createdAt) index. Only the page's
// gyms are enriched. Returns { items, meta }.
export async function getCustomerBookingsPage(customerId, { limit = 50, cursor = null } = {}) {
  try {
    const { items: pageRows, meta } = finishPage(await prisma.booking.findMany({
      where: { customerId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...pageArgs({ limit, cursor }),
    }), limit);
    let bookings = pageRows.map(normalizeBookingMoney);

    // Self-heal: a booking stuck at `pending` (process died between
    // reserving the slot and confirming payment) gets resolved the next
    // time the customer views their bookings — confirmed if they were
    // actually charged, released otherwise. See reconcileStalePendingBooking.
    const staleIds = new Set(bookings.filter(isStalePending).map((b) => b.id));
    if (staleIds.size) {
      const staleBookings = bookings.filter((b) => staleIds.has(b.id));
      const resolved = await Promise.all(staleBookings.map((b) => reconcileStalePendingBooking(b).catch(() => b)));
      const resultById = new Map(resolved.map((r, i) => [staleBookings[i].id, r]));
      bookings = bookings
        .filter((b) => !staleIds.has(b.id) || resultById.get(b.id))
        .map((b) => (staleIds.has(b.id) ? resultById.get(b.id) : b));
    }

    // Enrich with gym details so the customer sees gym names (not "Gym #id").
    // Fetch each unique gym once; best-effort — a gym lookup failure leaves that field null.
    const uniqueGymIds = [...new Set(bookings.map(b => b.gymId))];
    const gymMap = {};
    await Promise.all(uniqueGymIds.map(async (gymId) => {
      const card = await getGymCard(gymId);
      if (card) {
        gymMap[gymId] = {
          id: card.id,
          name: card.name,
          address: card.address,
          city: card.city,
          imageUrl: card.imageUrl,
        };
      }
    }));

    // Strip partner-internal fields before this reaches the customer. Two
    // families:
    //   - the partner's private override note ("phone dead, verified manually")
    //     and who verified attendance — about the customer, not for them;
    //   - the platform/partner commercial split (commissionPct, partnerShare,
    //     walletTxId): the customer paid `amount`, and how much of it the gym
    //     keeps versus the platform is not theirs to see. Spreading the raw
    //     row leaked all of these on the app's own booking list.
    // Every booking gets a signed check-in token regardless of status —
    // verifyAttendance's own status/date checks are what actually gate a
    // successful scan.
    // meta was computed from the raw page above, so a stale-pending booking
    // dropped by the self-heal never breaks the cursor chain.
    const items = bookings.map(b => {
      const {
        attendanceOverrideReason, attendanceVerifiedBy,
        commissionPct, partnerShare, walletTxId, payoutAmount, payoutCreditedAt,
        ...safe
      } = b;
      return { ...safe, gym: gymMap[b.gymId] || null, qrToken: signQrToken(b.id, b.gymId) };
    });
    return { items, meta };
  } catch (err) {
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

// Internal: booking counts per slot start time for a gym on a given date.
// Used by gym-service to hide slots that have reached capacity.
export async function getSlotCounts(gymId, date) {
  // classId: null — class bookings have their own separate capacity pool
  // (see reserveBookingSlot/getClassCounts) and must not count against a
  // gym's plain-slot availability even if a class happens to share a
  // startTime with a walk-in slot.
  const bookings = await prisma.booking.findMany({
    where: { gymId, date, classId: null, status: { not: 'cancelled' } },
    select: { startTime: true },
  });
  const counts = {};
  for (const b of bookings) {
    counts[b.startTime] = (counts[b.startTime] || 0) + 1;
  }
  return counts;
}

// Internal batch variant of getSlotCounts for gym-service's availability
// endpoint: one grouped query for an inclusive date range instead of one call
// per day. Returns { [date]: { [startTime]: count } }; dates with no bookings
// are absent. Same filter as getSlotCounts (plain slots only, not cancelled).
// Booking.date is a zero-padded ISO string, so string range comparison orders
// correctly.
export async function getSlotCountsRange(gymId, from, to) {
  const rows = await prisma.booking.groupBy({
    by: ['date', 'startTime'],
    where: { gymId, classId: null, status: { not: 'cancelled' }, date: { gte: from, lte: to } },
    _count: { _all: true },
  });
  const byDate = {};
  for (const r of rows) {
    (byDate[r.date] ||= {})[r.startTime] = r._count._all;
  }
  return byDate;
}

// Internal: booking counts for a single recurring class across a set of
// upcoming occurrence dates — mirrors getSlotCounts above but keyed by date
// (a class has one fixed startTime; what varies is which future date) since
// classId is now the capacity-pool key instead of gymId+startTime. Used by
// gym-service to annotate class occurrences with remaining capacity.
export async function getClassCounts(classId, dates) {
  const bookings = await prisma.booking.findMany({
    where: { classId, date: { in: dates }, status: { not: 'cancelled' } },
    select: { date: true },
  });
  const counts = {};
  for (const b of bookings) {
    counts[b.date] = (counts[b.date] || 0) + 1;
  }
  return counts;
}

// Internal, called by wallet-service's closeOutSubscriptionIfLapsed to work
// out how many of the plan's days were actually visited. Counts `completed`
// only (not `confirmed`/`started`) since those haven't been attendance-
// verified yet and a lapsed plan's window has already closed.
export async function getCompletedVisitCountForSubscription(subscriptionId) {
  return prisma.booking.count({
    where: { subscriptionId, status: 'completed' },
  });
}

// Internal, called by auth-service's attendance-SaaS re-engagement sweep —
// bulk "has ever completed a booking" check across a batch of candidate
// customerIds, so the sweep isn't making one HTTP round trip per candidate.
// Returns only the subset that has at least one completed booking; a
// gym-linked signup absent from this list (and from wallet-service's
// equivalent has-purchased-batch) is the actual "never engaged" signal.
export async function getCustomerIdsWithCompletedBooking(customerIds) {
  const rows = await prisma.booking.findMany({
    where: { customerId: { in: customerIds }, status: 'completed' },
    select: { customerId: true },
    distinct: ['customerId'],
  });
  return rows.map((r) => r.customerId);
}

// Internal, called by wallet-service's getMySubscriptionsService to decide
// whether to surface the mid-period "gift box" teaser on a still-active
// subscription — not-cancelled (rather than completed-only) so a booked-but-
// not-yet-visited slot for today still counts as "not missed".
export async function getLastVisitDateForSubscription(subscriptionId) {
  const latest = await prisma.booking.findFirst({
    where: { subscriptionId, status: { not: 'cancelled' } },
    orderBy: { date: 'desc' },
    select: { date: true },
  });
  return latest?.date ?? null;
}

// Internal, called by gym-service before a gobhi hard-deletes a gym — a gym
// with any booking history (even cancelled) must be deactivated instead, since
// deleting it would orphan these rows' gymId with no way to render them.
export async function getBookingCountForGym(gymId) {
  return prisma.booking.count({ where: { gymId } });
}

// Shared by every booking list that shows a partner or gobhi staff member
// who the customer is — batch-resolves name + profile photo via
// auth-service, deliberately excluding phone (partners must never see a
// customer's phone number; admin's new attendance/presence views follow the
// same convention rather than introduce a looser rule for staff). Also
// strips slotShiftWarning, which is customer-facing only. Originally
// inlined once in getGymBookings; now shared by the live-occupancy and
// admin bookings-explorer reads too.
//
// { withFirstVisit: true } adds the coach-journey B3 "first visit" badge to
// each row (see firstVisitEarliestByCustomer) — only the partner booking
// list passes it, per the contract. The consent flag rides the same
// /internal/users/batch call the names already use, so the badge adds no
// extra auth round trip.
async function enrichBookingsWithCustomerInfo(bookings, { withFirstVisit = false } = {}) {
  const uniqueCustomerIds = [...new Set(bookings.map(b => b.customerId))];
  const customerMap = {};
  if (uniqueCustomerIds.length) {
    try {
      const batchRes = await axios.post(
        `${AUTH_SERVICE_URL}/internal/users/batch`,
        { ids: uniqueCustomerIds },
        await internalHeadersFor(AUTH_SERVICE_URL),
      );
      const users = batchRes.data?.data || [];
      for (const u of users) {
        customerMap[u.id] = {
          name: u.name || null,
          photoUrl: u.profileImageUrl || null,
          firstVisitBadgeConsent: u.firstVisitBadgeConsent === true,
        };
      }
    } catch (_) { /* leave customerMap empty — graceful degradation */ }
  }

  // First-visit badge: earliest attendance instant per customer across all
  // three check-in sources. Computed only when asked for — the admin/live/
  // member-activity lists don't carry the badge and shouldn't pay for it.
  let earliestByCustomer = null;
  if (withFirstVisit && uniqueCustomerIds.length) {
    try {
      earliestByCustomer = await firstVisitEarliestByCustomer(uniqueCustomerIds);
    } catch (err) {
      console.error('firstVisit earliest-attendance lookup failed:', err.message);
      earliestByCustomer = null;
    }
  }

  return bookings.map(b => {
    const { slotShiftWarning, ...safe } = b;
    return {
      ...safe,
      customerName: customerMap[b.customerId]?.name ?? null,
      customerPhotoUrl: customerMap[b.customerId]?.photoUrl ?? null,
      ...(withFirstVisit
        ? {
            firstVisit: earliestByCustomer
              ? isFirstVisit(b, customerMap[b.customerId]?.firstVisitBadgeConsent === true, earliestByCustomer)
              : false,
          }
        : {}),
    };
  });
}

export async function getGymBookings(gymId, partnerId) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);

    // Latest-first, capped at a bounded window. The partner-web bookings
    // table renders recent sessions, not an archive — returning every booking
    // a long-lived gym has no cap on creates an unbounded payload that grows
    // with age and eventually times out the screen's fetch.
    let bookings = await prisma.booking.findMany({
      where: { gymId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    bookings = bookings.map(normalizeBookingMoney);
    // withFirstVisit: the partner booking list carries the coach-journey B3
    // "first visit" badge per booking (contract: "partner booking list /
    // verify responses").
    return enrichBookingsWithCustomerInfo(bookings, { withFirstVisit: true });
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

// Admin (gobhi) equivalent of getGymBookings — no ownership check (gobhi can
// view any gym), same name+photo-only customer enrichment. Closes the
// gap-analysis finding that admin had NO bookings/presence list at all,
// while partners already had one for their own gym.
export async function getGymBookingsAdmin(gymId) {
  try {
    let bookings = await prisma.booking.findMany({
      where: { gymId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    bookings = bookings.map(normalizeBookingMoney);
    return enrichBookingsWithCustomerInfo(bookings);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Live occupancy ---------------------------------------------------------
//
// "started" is the one BookingStatus value that means attendance has been
// verified AND completeBooking hasn't run yet — i.e. the session is
// currently in progress. There's no separate "check-out" event, so this is
// the closest real signal to "who's in the building right now" without
// adding new state. A `started` booking whose session window has already
// closed (partner never called complete) still counts here — that's a
// legitimate "still open" case for this endpoint to surface, not a bug to
// filter out; ops follow-up on stale `started` rows is a separate concern.
async function fetchLiveOccupancy(where) {
  let sessions = await prisma.booking.findMany({
    where: { ...where, status: 'started' },
    orderBy: { attendedAt: 'asc' },
  });
  sessions = sessions.map(normalizeBookingMoney);
  return enrichBookingsWithCustomerInfo(sessions);
}

export async function getGymLiveOccupancy(gymId, partnerId) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    const sessions = await fetchLiveOccupancy({ gymId });
    return { count: sessions.length, sessions };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Admin: all gyms (or one, if gymId given) — grouped by gym so the portal
// can show "N gyms active, M people in session platform-wide" plus a
// per-gym drill-down, not just one flat list.
export async function getAdminLiveOccupancy(gymId) {
  try {
    const sessions = await fetchLiveOccupancy(gymId ? { gymId } : {});
    const byGym = new Map();
    for (const s of sessions) {
      const bucket = byGym.get(s.gymId) ?? { gymId: s.gymId, count: 0 };
      bucket.count += 1;
      byGym.set(s.gymId, bucket);
    }
    return {
      totalActive: sessions.length,
      byGym: [...byGym.values()].sort((a, b) => b.count - a.count),
      sessions,
    };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Live presence (who is in the gym right now, who just came or went) ----
//
// Unlike fetchLiveOccupancy above (a booked session that has not been completed),
// this is built from entrances and exits, so it covers members and guests alike
// and moves the moment someone scans in or out. The partner sees each person by
// first name and photo only, the same minimum the roster shows: no phone, email
// or date of birth ever leaves auth-service for this view.
async function firstNamesOf(ids) {
  const out = {};
  try {
    const res = await axios.post(
      `${AUTH_SERVICE_URL}/internal/users/batch`,
      { ids },
      await internalHeadersFor(AUTH_SERVICE_URL),
    );
    for (const u of res.data?.data || []) {
      out[u.id] = { name: u.name ? String(u.name).trim().split(/\s+/)[0] : null, photoUrl: u.profileImageUrl || null };
    }
  } catch (_) { /* names are a nicety: the counts still work without them */ }
  return out;
}

export async function getGymLivePresence(gymId, partnerId) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    return await liveSnapshot(gymId, { nameOf: firstNamesOf });
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Attendance heatmap (which day, what time) -----------------------------
//
// Answers "which day had how much attendance at what time" directly: `cells`
// is the literal per-date, per-hour breakdown; `weekdayHourPattern` rolls
// that up into a day-of-week x hour-of-day pattern (e.g. "Mondays 6-7am are
// busiest"), which stays legible even once the raw date grid gets sparse at
// typical single-gym booking volumes. Counts real attendance (attendedAt
// not null), not just bookings — a booking that was made but never checked
// in isn't "attendance."
const HEATMAP_MAX_DAYS = 90;

function attendanceHeatmapDateRange(days) {
  // Booking.date is an IST calendar day ("YYYY-MM-DD"), so the window bounds
  // must be IST calendar days too. Deriving them from Date#toISOString gave
  // UTC days, which are 5h30m behind IST: after 18:30 IST the UTC "today" is
  // still yesterday, dropping every check-in booked for today from the grid.
  const todayString = todayDateStringIST();
  const todayMs = new Date(`${todayString}T00:00:00+05:30`).getTime();
  const fromMs = todayMs - days * 24 * 60 * 60 * 1000;
  const fromDateString = new Date(fromMs + IST_OFFSET_MS).toISOString().slice(0, 10);
  return { gte: fromDateString, lte: todayString };
}

async function computeAttendanceHeatmap(baseWhere, days) {
  const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= HEATMAP_MAX_DAYS
    ? Number(days) : 30;
  const rows = await prisma.booking.groupBy({
    by: ['date', 'startTime'],
    where: { ...baseWhere, date: attendanceHeatmapDateRange(n), attendedAt: { not: null } },
    _count: true,
  });

  return { days: n, ...formatAttendanceHeatmap(rows) };
}

function formatAttendanceHeatmap(rows) {
  const cells = rows.map((r) => ({
    date: r.date,
    hour: parseInt(String(r.startTime).split(':')[0], 10) || 0,
    count: r._count,
  }));

  const byWeekdayHour = new Map();
  for (const cell of cells) {
    const istMs = new Date(`${cell.date}T00:00:00Z`).getTime() + IST_OFFSET_MS;
    const weekday = new Date(istMs).getUTCDay(); // 0 = Sunday, in IST
    const key = `${weekday}-${cell.hour}`;
    byWeekdayHour.set(key, (byWeekdayHour.get(key) || 0) + cell.count);
  }
  const weekdayHourPattern = [...byWeekdayHour.entries()].map(([key, count]) => {
    const [weekday, hour] = key.split('-').map(Number);
    return { weekday, hour, count };
  });

  return { cells, weekdayHourPattern };
}

export async function getGymAttendanceHeatmap(gymId, partnerId, days) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    return computeAttendanceHeatmap({ gymId }, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Admin: one gym (gymId given) or platform-wide (omitted).
export async function getAdminAttendanceHeatmap(gymId, days) {
  try {
    return computeAttendanceHeatmap(gymId ? { gymId } : {}, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Per-member activity (most/least active, time spent, routine-vs-varied) --
//
// One shared dataset per gym that both partner and admin sort/slice into
// several distinct views client-side (most active, least active, most/least
// time spent, shows-up-at-the-same-time vs varies) — computing all of it
// once per member is far cheaper than six separate leaderboard queries, and
// every one of those views is really just a different sort/reverse of the
// same per-member rows.
//
// Population: the attendance-SaaS wedge ONLY — the same set served on the
// partner Members page's roster. Two sources, both included and merged per
// customer:
//   1. Bookings covered by a subscription (isAttendanceSaas=true) that were
//      verified attended (attendedAt set).
//   2. QR/link geofence member check-ins (MemberAttendance) — these never
//      create a Booking row, so a read of just Booking used to silently drop
//      anyone who joined via the QR/link without pre-booking.
// Marketplace (non-SaaS) bookings are deliberately excluded so the leaderboard
// describes exactly the members shown in the roster above it.
//
// "Time spent" is the sum of each verified booking's BOOKED slot duration
// (endTime - startTime), not a measured presence duration — there's no
// check-out event anywhere in the system (see fetchLiveOccupancy's comment),
// so this is the closest real proxy: how much session time this member
// attended, not how long they were physically in the building. A bare
// QR/link check-in has no slot, so it contributes a visit + time-of-day but
// zero minutes.
//
// "Same-time-ness" (consistencyRatio) is computed from the member's ARRIVAL
// time — the attendance timestamp (attendedAt / checkedInAt, converted to
// IST) — not the booked slot's startTime, so "Routine 7 AM" reflects when
// they actually showed up. Clustered with a fixed time tolerance rather than
// bucketed by clock hour (see clusterSameTimeVisits); close to 1 means
// "always shows up around the same time", low means their visit times vary a
// lot. Only meaningful with 2+ visits — a single visit trivially scores 1.0.
const MEMBER_ACTIVITY_MAX_DAYS = 90;
function minutesBetweenTimes(startTime, endTime) {
  const [sh, sm] = String(startTime).split(':').map(Number);
  const [eh, em] = String(endTime).split(':').map(Number);
  if ([sh, sm, eh, em].some((n) => !Number.isFinite(n))) return 0;
  return Math.max(0, (eh * 60 + em) - (sh * 60 + sm));
}

// IST = UTC + 5:30. Minutes-of-day of a stored attendance timestamp — all
// service timestamps persist as UTC, and "what hour did they really come"
// must be read in the gym's local day, not UTC.
function minutesOfDayIST(date) {
  if (!date) return 0;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return 0;
  return (d.getUTCHours() * 60 + d.getUTCMinutes() + 330) % 1440;
}

// clusterSameTimeVisits now lives in utils/visitClustering.js (shared with the
// member visit patterns); re-exported so existing importers keep working.
export { clusterSameTimeVisits };

async function computeMemberActivity(gymId, days) {
  const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= MEMBER_ACTIVITY_MAX_DAYS
    ? Number(days) : 7;
  const { fromDateString, todayString } = istDateWindow(n);

  const [bookings, memberCheckins] = await Promise.all([
    prisma.booking.findMany({
      where: { gymId, attendedAt: { not: null }, isAttendanceSaas: true, date: { gte: fromDateString, lte: todayString } },
      select: { customerId: true, startTime: true, endTime: true, attendedAt: true },
    }),
    prisma.memberAttendance.findMany({
      where: { gymId, date: { gte: fromDateString, lte: todayString } },
      select: { customerId: true, checkedInAt: true },
    }),
  ]);

  const byCustomer = new Map();
  const accountFor = (customerId) => {
    const entry = byCustomer.get(customerId) ?? { customerId, visitCount: 0, totalMinutes: 0, visitTimes: [], lastVisitAt: null };
    byCustomer.set(customerId, entry);
    return entry;
  };
  for (const b of bookings) {
    const entry = accountFor(b.customerId);
    entry.visitCount += 1;
    entry.totalMinutes += minutesBetweenTimes(b.startTime, b.endTime);
    entry.visitTimes.push(minutesOfDayIST(b.attendedAt));
    // Churn-radar input: the latest verified visit, across both wedges,
    // so the partner app can flag "hasn't been in for N days" members.
    if (!entry.lastVisitAt || b.attendedAt > entry.lastVisitAt) entry.lastVisitAt = b.attendedAt;
  }
  for (const m of memberCheckins) {
    const entry = accountFor(m.customerId);
    entry.visitCount += 1;
    entry.visitTimes.push(minutesOfDayIST(m.checkedInAt));
    if (!entry.lastVisitAt || m.checkedInAt > entry.lastVisitAt) entry.lastVisitAt = m.checkedInAt;
  }

  const rows = [...byCustomer.values()].map((e) => {
    const { mostCommonHour, consistencyRatio } = clusterSameTimeVisits(e.visitTimes);
    return {
      customerId: e.customerId,
      visitCount: e.visitCount,
      totalMinutes: e.totalMinutes,
      mostCommonHour,
      consistencyRatio,
      lastVisitAt: e.lastVisitAt instanceof Date ? e.lastVisitAt.toISOString() : e.lastVisitAt,
    };
  });

  const enriched = await enrichBookingsWithCustomerInfo(rows.map((r) => ({ customerId: r.customerId })));
  const nameByCustomer = new Map(enriched.map((e) => [e.customerId, e.customerName]));

  return {
    windowDays: n,
    members: rows.map((r) => ({ ...r, customerName: nameByCustomer.get(r.customerId) ?? null })),
  };
}

export async function getMemberActivityForGym(gymId, partnerId, days) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    return computeMemberActivity(gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// One member's visit patterns at one gym, for the partner's member profile:
// when they usually come, which days, how steady, how long they stay. Only this
// gym's visits are read (never the customer's visits elsewhere), and the partner
// must own the gym. Counts both kinds of verified visit — an attended booking and
// a member check-in — the same two sources the roster's activity view uses.
export async function getMemberVisitPatterns(gymId, customerId, partnerId, days) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    const requested = Number(days);
    const windowDays = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 365) : 90;
    const { fromDateString, todayString } = istDateWindow(windowDays);
    const [bookings, memberCheckins] = await Promise.all([
      prisma.booking.findMany({
        where: { gymId, customerId, attendedAt: { not: null }, date: { gte: fromDateString, lte: todayString } },
        select: { date: true, attendedAt: true },
      }),
      prisma.memberAttendance.findMany({
        where: { gymId, customerId, date: { gte: fromDateString, lte: todayString } },
        select: { date: true, checkedInAt: true, checkedOutAt: true },
      }),
    ]);
    const visits = [
      ...bookings.map((b) => ({ date: b.date, at: b.attendedAt, kind: 'booking' })),
      ...memberCheckins.map((m) => ({ date: m.date, at: m.checkedInAt, kind: 'member', checkedOutAt: m.checkedOutAt })),
    ];
    return summarizeVisitPatterns(visits, { today: todayString, windowDays });
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Admin: any specific gym (gobhi isn't restricted to gyms they own).
export async function getMemberActivityAdmin(gymId, days) {
  try {
    return computeMemberActivity(gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Trainer attendance + training-session linking --------------------------
//
// Two independent concerns, deliberately kept as separate tables: presence
// (TrainerAttendance — did this trainer show up today) and relationships
// (TrainingSession — which of today's attended customer bookings did this
// trainer run). A trainer might check in once and train several customers
// across the day, or check in and train no one that visit — collapsing
// these into one table would force a false 1:1 between them.

const TRAINER_GEOFENCE_METERS = 300; // same radius as customer self-check-in

// Verifies the requesting trainer is actually employed by gymId before
// handing back trainer-scoped writes/reads — same posture as
// assertPartnerOwnsGym, just checking auth-service's User.trainerGymId
// instead of gym-service's Gym.partnerId (a trainer's employer is recorded
// in a different service's database than a partner's own gym).
async function assertTrainerBelongsToGym(trainerId, gymId) {
  let trainer;
  try {
    const res = await axios.get(`${AUTH_SERVICE_URL}/internal/${trainerId}`, await internalHeadersFor(AUTH_SERVICE_URL));
    trainer = res.data?.data || res.data;
  } catch (_) {
    throw { status: 404, error: 'Trainer not found' };
  }
  if (!trainer || trainer.trainerGymId !== gymId) {
    throw { status: 403, error: 'Forbidden' };
  }
  return trainer;
}

export async function trainerCheckIn(trainerId, gymId, lat, lng) {
  try {
    await assertTrainerBelongsToGym(trainerId, gymId);

    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || gym?.lat == null || gym?.lng == null) {
      throw { status: 400, error: 'Location is required to check in' };
    }
    if (distanceMeters(lat, lng, gym.lat, gym.lng) > TRAINER_GEOFENCE_METERS) {
      throw { status: 400, error: 'You need to be at the gym to check in', code: 'OUTSIDE_GEOFENCE' };
    }

    const date = todayDateStringIST();
    const attendance = await prisma.trainerAttendance.upsert({
      where: { trainerId_date: { trainerId, date } },
      update: { checkedInAt: new Date() },
      create: { trainerId, gymId, date, method: 'qr_geofence_self' },
    });
    track('trainer_checked_in', trainerId, { gym_id: gymId, date });
    return attendance;
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

const TRAINER_ATTENDANCE_MAX_DAYS = 90;

export async function getMyTrainerAttendance(trainerId, gymId, days) {
  try {
    await assertTrainerBelongsToGym(trainerId, gymId);
    const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= TRAINER_ATTENDANCE_MAX_DAYS
      ? Number(days) : 30;
    const { fromDateString, todayString } = istDateWindow(n);

    const rows = await prisma.trainerAttendance.findMany({
      where: { trainerId, gymId, date: { gte: fromDateString, lte: todayString } },
      orderBy: { date: 'desc' },
    });
    return { windowDays: n, daysAppeared: rows.length, checkIns: rows };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// What a trainer picks from to log "I trained this customer" — every
// booking at this gym, today, that's actually been attended (status
// started/completed, attendedAt set), plus whether it's already claimed by
// some trainer (never necessarily this one — a partner might have multiple
// trainers, and re-logging is a correction, not a race).
export async function getTodaysTrainableBookings(gymId) {
  try {
    const todayString = todayDateStringIST();
    let bookings = await prisma.booking.findMany({
      where: { gymId, date: todayString, attendedAt: { not: null } },
      orderBy: { attendedAt: 'desc' },
    });
    bookings = bookings.map(normalizeBookingMoney);
    const enriched = await enrichBookingsWithCustomerInfo(bookings);

    const sessions = await prisma.trainingSession.findMany({
      where: { bookingId: { in: bookings.map((b) => b.id) } },
      select: { bookingId: true, trainerId: true },
    });
    const trainerByBooking = new Map(sessions.map((s) => [s.bookingId, s.trainerId]));

    return enriched.map((b) => ({ ...b, loggedTrainerId: trainerByBooking.get(b.id) ?? null }));
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

export async function logTrainingSession(trainerId, gymId, bookingId) {
  try {
    await assertTrainerBelongsToGym(trainerId, gymId);
    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking || booking.gymId !== gymId) {
      throw { status: 404, error: 'Booking not found at this gym' };
    }
    if (!booking.attendedAt) {
      throw { status: 400, error: 'This booking has not been attended yet' };
    }
    const session = await prisma.trainingSession.upsert({
      where: { bookingId },
      update: { trainerId },
      create: { bookingId, trainerId, gymId, customerId: booking.customerId },
    });
    track('training_session_logged', trainerId, { gym_id: gymId, booking_id: bookingId, customer_id: booking.customerId });
    return session;
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Shared by the trainer's own view and the partner/admin "who has this
// trainer actually been training" drill-down — the ownership check differs
// per caller (see the three wrappers below), the query and customer-name
// enrichment don't.
async function computeTrainerSessions(trainerId, gymId, days) {
  const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= TRAINER_ATTENDANCE_MAX_DAYS
    ? Number(days) : 30;
  const fromDate = new Date();
  fromDate.setDate(fromDate.getDate() - n);

  const sessions = await prisma.trainingSession.findMany({
    where: { trainerId, gymId, createdAt: { gte: fromDate } },
    orderBy: { createdAt: 'desc' },
  });
  const customerIds = [...new Set(sessions.map((s) => s.customerId))];
  const nameByCustomer = new Map();
  if (customerIds.length) {
    try {
      const batchRes = await axios.post(
        `${AUTH_SERVICE_URL}/internal/users/batch`, { ids: customerIds }, await internalHeadersFor(AUTH_SERVICE_URL),
      );
      for (const u of batchRes.data?.data || []) nameByCustomer.set(u.id, u.name || null);
    } catch (_) { /* graceful degradation */ }
  }
  return {
    windowDays: n,
    uniqueCustomerCount: customerIds.length,
    sessions: sessions.map((s) => ({ ...s, customerName: nameByCustomer.get(s.customerId) ?? null })),
  };
}

export async function getMyTrainingSessions(trainerId, gymId, days) {
  try {
    await assertTrainerBelongsToGym(trainerId, gymId);
    return computeTrainerSessions(trainerId, gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Partner drill-down: "which customers has THIS trainer at my gym been
// training" — the identity half of the overview dashboard's counts.
export async function getTrainerSessionsForPartner(trainerId, gymId, partnerId, days) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    await assertTrainerBelongsToGym(trainerId, gymId);
    return computeTrainerSessions(trainerId, gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

export async function getTrainerSessionsAdmin(trainerId, gymId, days) {
  try {
    await assertTrainerBelongsToGym(trainerId, gymId);
    return computeTrainerSessions(trainerId, gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Partner/admin dashboard: for every trainer at this gym, how many days
// they appeared in the window and how many distinct customers they've
// trained — "this data will be gold" per the ask this was built for.
async function computeTrainersOverview(gymId, days) {
  const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= TRAINER_ATTENDANCE_MAX_DAYS
    ? Number(days) : 30;
  const { fromDateString, todayString } = istDateWindow(n);
  const fromDate = new Date(`${fromDateString}T00:00:00+05:30`);

  const [attendanceRows, sessionRows] = await Promise.all([
    prisma.trainerAttendance.findMany({
      where: { gymId, date: { gte: fromDateString, lte: todayString } },
      select: { trainerId: true, date: true },
    }),
    prisma.trainingSession.findMany({
      where: { gymId, createdAt: { gte: fromDate } },
      select: { trainerId: true, customerId: true },
    }),
  ]);

  const byTrainer = new Map();
  const get = (trainerId) => {
    if (!byTrainer.has(trainerId)) {
      byTrainer.set(trainerId, { trainerId, daysAppeared: 0, sessionCount: 0, customerIds: new Set() });
    }
    return byTrainer.get(trainerId);
  };
  for (const row of attendanceRows) get(row.trainerId).daysAppeared += 1;
  for (const row of sessionRows) {
    const entry = get(row.trainerId);
    entry.sessionCount += 1;
    entry.customerIds.add(row.customerId);
  }

  return {
    windowDays: n,
    trainers: [...byTrainer.values()].map((t) => ({
      trainerId: t.trainerId,
      daysAppeared: t.daysAppeared,
      sessionCount: t.sessionCount,
      uniqueCustomerCount: t.customerIds.size,
    })),
  };
}

export async function getTrainersOverviewForGym(gymId, partnerId, days) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);
    return computeTrainersOverview(gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

export async function getTrainersOverviewAdmin(gymId, days) {
  try {
    return computeTrainersOverview(gymId, days);
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// ---- Top-performing gyms (admin leaderboard) --------------------------------
//
// The mirror image of the existing getAdminAttendanceByGym (which sorts
// worst-attendance-first for triage) — this ranks EVERY gym by revenue over
// a selectable window, with attendance shown alongside so the same view can
// answer "who's making the most money" and "who's busiest" at once. Reads
// this service's own operational Booking table directly rather than the
// separate analytics_events pool — `amount`/`status`/`attendedAt` here are
// the ground truth, no need to go through the analytics sink for this.
export async function getTopPerformingGyms(days, limit) {
  try {
    const n = Number.isFinite(Number(days)) && Number(days) > 0 && Number(days) <= 365
      ? Number(days) : 30;
    const cappedLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const { fromDateString, todayString } = istDateWindow(n);

    const [revenueGroups, attendanceGroups] = await Promise.all([
      prisma.booking.groupBy({
        by: ['gymId'],
        where: { date: { gte: fromDateString, lte: todayString }, status: 'completed' },
        _sum: { amount: true },
        _count: true,
      }),
      prisma.booking.groupBy({
        by: ['gymId'],
        where: { date: { gte: fromDateString, lte: todayString }, attendedAt: { not: null } },
        _count: true,
      }),
    ]);

    const attendanceByGym = new Map(attendanceGroups.map((g) => [g.gymId, g._count]));
    const rows = revenueGroups
      .map((g) => ({
        gymId: g.gymId,
        revenue: Number(g._sum.amount || 0),
        completedBookings: g._count,
        attendanceCount: attendanceByGym.get(g.gymId) || 0,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, cappedLimit);

    return { days: n, gyms: rows };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

export async function confirmBooking(bookingId, gymId, partnerId) {
  try {
    // 1. Find booking
    const booking = normalizeBookingMoney(await prisma.booking.findUnique({
      where: { id: bookingId }
    }));

    if (!booking) {
      throw {
        status: 404,
        error: 'Booking not found'
      };
    }

    // 2. Verify booking belongs to gym
    if (booking.gymId !== gymId) {
      throw {
        status: 403,
        error: 'Forbidden'
      };
    }

    // 3. Verify partner owns this gym
    let gym;
    try {
      const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
      gym = gymRes.data?.data || gymRes.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }
    if (!gym || gym.partnerId !== partnerId) throw { status: 403, error: 'Forbidden' };

    // 4. Verify status is 'pending'
    if (booking.status !== 'pending') {
      throw {
        status: 400,
        error: booking.status === 'confirmed'
          ? 'This booking is already confirmed'
          : `Booking cannot be confirmed (status: ${booking.status})`
      };
    }

    // 5. Atomically flip pending -> confirmed
    const { count } = await prisma.booking.updateMany({
      where: { id: bookingId, status: 'pending' },
      data: { status: 'confirmed' },
    });
    if (count !== 1) {
      throw {
        status: 400,
        error: 'Booking cannot be confirmed'
      };
    }
    const confirmedBooking = normalizeBookingMoney(await prisma.booking.findUnique({ where: { id: bookingId } }));

    // 6. Fire notifications
    await notifyOnConfirmation(confirmedBooking, {
      customerId: booking.customerId,
      gymId,
      date: booking.date,
      startTime: booking.startTime,
      subscriptionId: booking.subscriptionId,
      city: gym.city,
    });

    return confirmedBooking;
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

export async function getGymSalesSummary(gymId, partnerId) {
  try {
    const gym = await assertPartnerOwnsGym(gymId, partnerId);
    const effectiveCommissionPct = gym.commissionPct ?? BOOKING_COMMISSION_PERCENT;

    // All buckets key off the session `date` (YYYY-MM-DD string) for consistency,
    // and that date is ALWAYS an IST calendar date (see slotTiming.js). "Today"
    // must therefore be today-in-IST, not today-in-UTC — between IST 00:00 and
    // 05:29 the two differ, and reporting yesterday as "today" (or rolling the
    // week/month/year windows back a day) shifted the partner-app revenue tiles
    // by a day every IST night.
    // YYYY-MM-DD sorts lexicographically, so string >= comparisons are valid date ranges.
    const toDateString = (d) => d.toISOString().split('T')[0];
    const todayString = todayDateStringIST();
    const weekAgoString = toDateString(new Date(Date.now() + IST_OFFSET_MS - 7 * 24 * 60 * 60 * 1000));
    const monthAgoString = toDateString(new Date(Date.now() + IST_OFFSET_MS - 30 * 24 * 60 * 60 * 1000));
    const yearAgoString = toDateString(new Date(Date.now() + IST_OFFSET_MS - 365 * 24 * 60 * 60 * 1000));

    // One fetch, bucketed in JS — cheaper than 5 near-identical aggregate
    // queries, and (more importantly) lets `net` be summed from each
    // booking's own stored `partnerShare` — the exact figure completeBooking
    // actually credited — instead of re-deriving an approximate net by
    // applying today's flat BOOKING_COMMISSION_PERCENT to the gross sum.
    // That approximation drifted from the real wallet balance two ways: a
    // booking's snapshotted commissionPct can differ from the CURRENT
    // percent if it's ever changed, and legacy "upfront"-model subscription
    // bookings (subscriptionId set, partnerShare null) get ZERO wallet
    // credit at completion — that partner was already paid in full at
    // subscription purchase — so lumping their gross amount into a flat
    // 80%-of-everything formula overstated `net` relative to what actually
    // landed in the wallet. Current "perVisit"-model subscription bookings
    // do have a real partnerShare (their per-visit slice) and net out correctly.
    const bookings = await prisma.booking.findMany({
      where: { gymId, status: 'completed' },
      select: { date: true, amount: true, partnerShare: true, subscriptionId: true },
    });

    // Net for a single row — extracted so the combined bucket and the
    // marketplace/registration split below stay byte-for-byte consistent
    // (same fallback logic, no risk of the split drifting from the total).
    function netShare(b) {
      // Only legacy "upfront"-model subscription bookings have a null
      // partnerShare here — that partner was already paid the full plan
      // share in one shot at subscription purchase, so it's excluded from
      // this per-booking payout sum. Current "perVisit" subscription
      // bookings have a real partnerShare (their per-visit slice) and flow
      // through the normal branch below like any other booking.
      if (b.subscriptionId && b.partnerShare == null) return 0;
      return b.partnerShare != null
        ? Number(b.partnerShare)
        : Number(b.amount) * (1 - effectiveCommissionPct / 100); // legacy rows predating partnerShare
    }

    function sumBucket(rows) {
      const gross = rows.reduce((sum, b) => sum + Number(b.amount), 0);
      const net = rows.reduce((sum, b) => sum + netShare(b), 0);
      return {
        count: rows.length,
        total: Math.round(gross * 100) / 100,
        net: Math.round(net * 100) / 100,
      };
    }

    // Marketplace (one-off, discovered-and-booked) vs registration
    // (subscription-covered — the attendance-SaaS "someone registered with
    // this gym and is visiting under a plan" revenue) — split purely on
    // subscriptionId, regardless of whether that subscription is under the
    // attendance-SaaS commission or an opted-out gym's standard rate, since
    // from the partner's perspective both are still "a member visiting
    // under a plan," not a one-off marketplace booking.
    function bucketFor(predicate) {
      const rows = bookings.filter(predicate);
      return {
        ...sumBucket(rows),
        marketplace: sumBucket(rows.filter((b) => b.subscriptionId == null)),
        registration: sumBucket(rows.filter((b) => b.subscriptionId != null)),
      };
    }

    return {
      today: bucketFor((b) => b.date === todayString),
      weekly: bucketFor((b) => b.date >= weekAgoString),
      monthly: bucketFor((b) => b.date >= monthAgoString),
      yearly: bucketFor((b) => b.date >= yearAgoString),
      lifetime: bucketFor(() => true),
      commissionPct: effectiveCommissionPct
    };
  } catch (err) {
    if (err.error) throw err;
    throw {
      status: 500,
      error: err.message || 'Server error', cause: err
    };
  }
}

function attendanceDateBuckets() {
  // Anchor on IST, not the server's UTC clock: `booking.date` is always an
  // IST calendar date (slotTiming.js), so a raw UTC "today" mislabels every
  // booking between IST 00:00 and 05:29 as yesterday's — the same off-by-one
  // todayDateStringIST() exists to prevent.
  const todayIstMs = Date.now() + IST_OFFSET_MS;
  const toDateString = (ms) => new Date(ms).toISOString().split('T')[0];
  return {
    todayString: toDateString(todayIstMs),
    weekAgoString: toDateString(todayIstMs - 7 * 24 * 60 * 60 * 1000),
    monthAgoString: toDateString(todayIstMs - 30 * 24 * 60 * 60 * 1000),
    yearAgoString: toDateString(todayIstMs - 365 * 24 * 60 * 60 * 1000),
  };
}

// Unlike getGymSalesSummary (which only ever counts `completed` bookings —
// inherently already in the past), "booked" here includes still-`confirmed`
// sessions, so each bucket's upper bound must be capped at today — otherwise
// future confirmed bookings would wrongly inflate the no-show count.
async function attendanceBucket(where) {
  const [booked, scanned, selfCheckin, manualVerify, manualOverride] = await Promise.all([
    prisma.booking.count({ where }),
    prisma.booking.count({ where: { ...where, attendanceMethod: 'qr_scan' } }),
    prisma.booking.count({ where: { ...where, attendanceMethod: 'qr_geofence_self' } }),
    prisma.booking.count({ where: { ...where, attendanceMethod: 'manual_verify' } }),
    prisma.booking.count({ where: { ...where, attendanceMethod: 'manual_override' } }),
  ]);
  const verified = scanned + selfCheckin + manualVerify + manualOverride;
  const noShow = booked - verified;
  return {
    booked, scanned, selfCheckin, manualVerify, manualOverride, noShow,
    verifiedAttendanceRate: booked ? scanned / booked : null,
    completionRate: booked ? verified / booked : null,
  };
}

export async function getGymAttendanceSummary(gymId, partnerId) {
  try {
    await assertPartnerOwnsGym(gymId, partnerId);

    const { todayString, weekAgoString, monthAgoString, yearAgoString } = attendanceDateBuckets();
    const bookedStatuses = { in: ['confirmed', 'started', 'completed'] };
    const [today, weekly, monthly, yearly] = await Promise.all([
      attendanceBucket({ gymId, date: { gte: todayString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ gymId, date: { gte: weekAgoString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ gymId, date: { gte: monthAgoString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ gymId, date: { gte: yearAgoString, lte: todayString }, status: bookedStatuses }),
    ]);
    return { today, weekly, monthly, yearly };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// First gobhi-gated routes in booking-service. gymId is optional — omitted
// means platform-wide.
export async function getAdminAttendanceSummary(gymId) {
  try {
    const { todayString, weekAgoString, monthAgoString, yearAgoString } = attendanceDateBuckets();
    const bookedStatuses = { in: ['confirmed', 'started', 'completed'] };
    const base = gymId ? { gymId } : {};
    const [today, weekly, monthly, yearly] = await Promise.all([
      attendanceBucket({ ...base, date: { gte: todayString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ ...base, date: { gte: weekAgoString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ ...base, date: { gte: monthAgoString, lte: todayString }, status: bookedStatuses }),
      attendanceBucket({ ...base, date: { gte: yearAgoString, lte: todayString }, status: bookedStatuses }),
    ]);
    return { today, weekly, monthly, yearly };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Per-gym breakdown for admin triage (spot problem gyms by no-show rate).
// Uses groupBy rather than looping attendanceBucket once per gym — that
// per-bucket-aggregate-call style is fine at "one partner's one gym" scale
// (getGymAttendanceSummary/getGymSalesSummary) but would be an N+1 query
// pattern run across every gym on the platform.
export async function getAdminAttendanceByGym(period = 'monthly') {
  try {
    const { todayString, weekAgoString, monthAgoString, yearAgoString } = attendanceDateBuckets();
    const fromDateString = { today: todayString, weekly: weekAgoString, monthly: monthAgoString, yearly: yearAgoString }[period] || monthAgoString;

    const where = { date: { gte: fromDateString, lte: todayString }, status: { in: ['confirmed', 'started', 'completed'] } };
    const [bookedGroups, methodGroups] = await Promise.all([
      prisma.booking.groupBy({ by: ['gymId'], where, _count: true }),
      prisma.booking.groupBy({ by: ['gymId', 'attendanceMethod'], where, _count: true }),
    ]);

    const methodByGym = {};
    for (const row of methodGroups) {
      methodByGym[row.gymId] = methodByGym[row.gymId] || {};
      methodByGym[row.gymId][row.attendanceMethod || 'none'] = row._count;
    }

    const rows = bookedGroups.map((g) => {
      const methods = methodByGym[g.gymId] || {};
      const scanned = methods.qr_scan || 0;
      const selfCheckin = methods.qr_geofence_self || 0;
      const manualVerify = methods.manual_verify || 0;
      const manualOverride = methods.manual_override || 0;
      const booked = g._count;
      const verified = scanned + selfCheckin + manualVerify + manualOverride;
      return {
        gymId: g.gymId,
        booked,
        scanned,
        selfCheckin,
        manualVerify,
        manualOverride,
        noShow: booked - verified,
        verifiedAttendanceRate: booked ? scanned / booked : null,
      };
    });
    rows.sort((a, b) => b.noShow - a.noShow);
    return rows;
  } catch (err) {
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Streak/calendar logic is deliberately left client-side — "what counts as
// a day", timezone, and grace-period rules are exactly the kind of thing
// that shouldn't be locked into the API prematurely. This just returns raw
// facts (totals + recent attended dates) for a client to compute with.
//
// Coach-journey B3: the totals now count all three check-in sources
// (verified bookings, MemberAttendance, IndependentCheckIn) through
// checkinDaysService — a linked member who never books must not look like
// they never show up. Totals are distinct showed-up days, not a flat row
// sum, so a booking and a same-day member check-in can't double count.
export async function getCustomerAttendanceSummary(customerId) {
  try {
    const { todayString } = attendanceDateBuckets();
    const monthStart = `${todayString.slice(0, 7)}-01`;
    const [days, lastAttendedAt] = await Promise.all([
      checkinDaysService.getDays(customerId),
      checkinDaysService.getLatestCheckInAt(customerId),
    ]);
    return {
      totalAttended: days.length,
      thisMonthAttended: days.filter((d) => d >= monthStart).length,
      lastAttendedAt,
      // Keep the historical cap and ordering: the 90 most recent days,
      // newest first (was: the 90 most recent attended bookings' dates).
      attendedDates: days.slice(-90).reverse(),
    };
  } catch (err) {
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Lifetime venue badges, derived only from persisted attendance. One visit
// per venue per IST day, including across booking/member sources. Booking
// days use attendedAt (not the scheduled slot date), matching checkinDaysService;
// member/independent rows already store the verified IST day in date.
// This projection never emits attendance signals or writes score/payment data.
//
// v1 keeps {gymId, firstVisitedAt, visitCount, gym} for partner gyms only.
// GET /mine/visited-gyms?version=2 opts into all venues, adding venueId
// ("partner:<id>" / "unclaimed:<id>") and nullable unclaimedGymId/gymId.
// UnclaimedGym.id is NOT a Gym.id: never merge by numeric id, name, location,
// or a later claim. Clients should key v2 badges by venueId, and refresh this
// read on return from any check-in flow; no separate badge state is persisted.
export async function getVisitedGyms(customerId, { version = 1 } = {}) {
  if (version !== 1 && version !== 2) {
    throw { status: 400, error: 'Unsupported visited-gyms version' };
  }
  try {
    const [bookings, members, independent] = await Promise.all([
      prisma.booking.findMany({
        where: { customerId, attendedAt: { not: null } },
        select: { gymId: true, attendedAt: true },
      }),
      prisma.memberAttendance.findMany({
        where: { customerId },
        select: { gymId: true, date: true, checkedInAt: true },
      }),
      version === 2 ? prisma.independentCheckIn.findMany({
        where: { customerId },
        select: { unclaimedGymId: true, date: true, checkedInAt: true },
      }) : [],
    ]);

    const venues = new Map();
    function addVisit(type, id, day, at) {
      const venueId = `${type}:${id}`;
      let venue = venues.get(venueId);
      if (!venue) {
        venue = { venueId, type, id, firstVisitedAt: at, days: new Set() };
        venues.set(venueId, venue);
      }
      venue.days.add(day);
      if (at < venue.firstVisitedAt) venue.firstVisitedAt = at;
    }
    for (const row of bookings) {
      const day = new Date(row.attendedAt.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
      addVisit('partner', row.gymId, day, row.attendedAt);
    }
    for (const row of members) addVisit('partner', row.gymId, row.date, row.checkedInAt);
    for (const row of independent) addVisit('unclaimed', row.unclaimedGymId, row.date, row.checkedInAt);

    // Metadata is best-effort enrichment; missing/deleted gyms retain a badge.
    const rows = [...venues.values()].sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id);
    return await Promise.all(rows.map(async (venue) => {
      let gym = null;
      if (venue.type === 'partner') {
        // Partner gyms go through the shared gym-card cache.
        const card = await getGymCard(venue.id);
        if (card) gym = { name: card.name, lat: card.lat, lng: card.lng, city: card.city };
      } else {
        try {
          const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/unclaimed-gyms/${venue.id}`, await internalHeadersFor(GYM_SERVICE_URL));
          const metadata = gymRes.data && Object.hasOwn(gymRes.data, 'data') ? gymRes.data.data : gymRes.data;
          if (metadata) gym = { name: metadata.name, lat: metadata.lat, lng: metadata.lng, city: metadata.city };
        } catch (_) { /* leave gym metadata null for this id */ }
      }
      return {
        ...(version === 2 ? {
          venueId: venue.venueId,
          unclaimedGymId: venue.type === 'unclaimed' ? venue.id : null,
        } : {}),
        gymId: venue.type === 'partner' ? venue.id : null,
        firstVisitedAt: venue.firstVisitedAt,
        visitCount: venue.days.size,
        gym,
      };
    }));
  } catch (err) {
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Customer-facing warning log — one row per early-scan confirmation (see
// verifyAttendance's SLOT_TIME_MISMATCH branch). Never surfaced to
// partners/admin.
export async function getMyAttendanceWarnings(customerId) {
  try {
    const warnings = await prisma.attendanceWarning.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });

    const uniqueGymIds = [...new Set(warnings.map((w) => w.gymId))];
    const gymNameById = {};
    await Promise.all(uniqueGymIds.map(async (gymId) => {
      const card = await getGymCard(gymId);
      if (card) gymNameById[gymId] = card.name || null;
    }));

    return {
      count: warnings.length,
      warnings: warnings.map((w) => ({
        bookingId: w.bookingId,
        gymId: w.gymId,
        gymName: gymNameById[w.gymId] ?? null,
        date: w.date,
        originalStartTime: w.originalStartTime,
        originalEndTime: w.originalEndTime,
        newStartTime: w.newStartTime,
        newEndTime: w.newEndTime,
        createdAt: w.createdAt,
      })),
    };
  } catch (err) {
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Public, unauthenticated — marketing-site aggregate stat only. Zero PII:
// no customerId/gymId breakdown, just a platform-wide count.
export async function getPublicAttendanceStats() {
  try {
    const { todayString } = attendanceDateBuckets();
    const monthStart = `${todayString.slice(0, 7)}-01`;
    const sessionsAttendedThisMonth = await prisma.booking.count({
      where: { attendedAt: { not: null }, date: { gte: monthStart } },
    });
    return { sessionsAttendedThisMonth, month: todayString.slice(0, 7) };
  } catch (err) {
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

// Is this person a guest of the gym? Returns their soonest live booking there, or
// null. Live means awaiting confirmation, confirmed, or in progress, for today or
// a later day. Someone with a booking has no reason to become a member, so a
// poster scan must never raise a membership request for them, whether or not the
// booking happens to be usable at this very moment (it may be tomorrow, or later
// today). Cancelled and completed bookings do not count: a past visit is not a
// booking. The soonest one is returned so the scan can tell them about it.
export async function nextLiveBookingAtGym(customerId, gymId) {
  const today = todayDateStringIST();
  const next = await prisma.booking.findFirst({
    where: {
      customerId,
      gymId,
      status: { in: ['pending', 'confirmed', 'started'] },
      // `date` is an IST calendar-date string, so a string comparison is a date
      // comparison.
      date: { gte: today },
    },
    orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    select: { date: true, startTime: true, endTime: true, status: true },
  });
  return next ? shapeUpcomingBooking(next, today) : null;
}

// Server-side presence proof shared by member check-in and QR join: the
// reported position must be within 50 m of the gym. Returns the gym record so
// callers can reuse it. (Coordinates are client-reported — the same trust the
// booking self-check-in already places in them.)
export async function assertAtGym(gymId, lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    throw { status: 400, error: 'Location is required to check in', code: 'LOCATION_REQUIRED' };
  }
  let gym;
  try {
    const gymRes = await axios.get(`${GYM_SERVICE_URL}/internal/${gymId}`, await internalHeadersFor(GYM_SERVICE_URL));
    gym = gymRes.data?.data || gymRes.data;
  } catch (_) {
    throw { status: 404, error: 'Gym not found' };
  }
  const withinRange = gym?.lat && gym?.lng ? distanceMeters(lat, lng, gym.lat, gym.lng) <= 50 : false;
  if (!withinRange) {
    throw { status: 400, error: "You don't seem to be at the gym yet — move closer and try again", code: 'TOO_FAR' };
  }
  return gym;
}

// Links the customer to the gym as an approved member. Only call this after
// assertAtGym has passed: physical presence is what makes the link instant,
// and auth-service owns every other rule (already linked elsewhere, removed by
// the gym, gym not approved) and answers with a coded error.
export async function joinGymViaQr(customerId, gymId) {
  try {
    const res = await axios.post(
      `${AUTH_SERVICE_URL}/internal/gym-links/qr-join`,
      { userId: customerId, gymId },
      await internalHeadersFor(AUTH_SERVICE_URL),
    );
    return res.data;
  } catch (err) {
    const body = err.response?.data;
    throw {
      status: err.response?.status || 502,
      error: body?.error || 'Could not join this gym right now',
      code: body?.code || 'JOIN_FAILED',
    };
  }
}

// ─── Attendance-SaaS: booking-free member check-in ────────────────────
// Linked members (User.linkedGymId) can check in without a pre-existing
// booking. One attendance record per customer+gym+day (upserted), and — per
// the 2026-08-27 decision — the same badge/streak/coin signal a real booking
// check-in would emit, so these customers see the same gamification the
// booking flow gives everyone else.
export async function memberCheckIn(gymId, customerId, lat, lng) {
  // 1. Verify this customer is linked to this gym.
  let user;
  try {
    const profileRes = await axios.get(`${AUTH_SERVICE_URL}/internal/${customerId}`, await internalHeadersFor(AUTH_SERVICE_URL));
    user = profileRes.data?.data || profileRes.data;
  } catch (_) {
    throw { status: 404, error: 'User not found' };
  }
  if (!user || user.linkedGymId !== gymId) {
    throw { status: 403, error: 'This gym is not your linked gym', code: 'NOT_LINKED_GYM' };
  }

  // Fail closed: a linkedGymId (or a successful booked visit) is not proof of
  // membership. Auth owns the approval decision; the client cannot supply it.
  if (user.gymLinkStatus !== 'approved') {
    throw { status: 403, error: 'Your membership request is waiting for gym approval. Ask the gym owner to review it.', code: 'MEMBERSHIP_PENDING' };
  }

  // 2. Geofence check (≤50m) — same radius as requestCheckIn's GPS check.
  const gym = await assertAtGym(gymId, lat, lng);

  // 3. One record per customer+gym+day. A same-day re-entry after checking
  // out re-nulls checkedOutAt in place — it must NOT create a second row (the
  // unique index below enforces that anyway) and must NOT re-notify
  // challenge-service: the day already earned its coin/streak signal on the
  // first check-in, and re-entry is the same visit day, not a new one.
  const todayString = todayDateStringIST();
  const existing = await prisma.memberAttendance.findUnique({
    where: { customerId_gymId_date: { customerId, gymId, date: todayString } },
  });
  if (existing) {
    if (existing.checkedOutAt) {
      await prisma.memberAttendance.update({
        where: { id: existing.id },
        data: { checkedOutAt: null },
      });
      // A real re-entry, not a duplicate tap — the member is checked in
      // again, so the GymLink ping applies here too (idempotent on auth's
      // side, which is what makes re-pinging safe).
      pingGymLinkCheckedIn(customerId, gymId);
      recordPresence({ gymId, customerId, kind: 'in', source: 'member', method: 'checkin' });
      return { attendanceId: existing.id, checkedInAt: existing.checkedInAt, alreadyCheckedIn: false };
    }
    return { attendanceId: existing.id, checkedInAt: existing.checkedInAt, alreadyCheckedIn: true };
  }
  const record = await prisma.memberAttendance.create({
    data: { customerId, gymId, date: todayString },
  });

  await emitMemberAttendanceSignals({ customerId, attendanceId: record.id, gymId, city: gym?.city });

  // A member check-in counts as a verified visit for the GymLink roster
  // exactly like a booked session does — ping auth so it can flip
  // firstVerifiedCheckinAt on the customer's active link (B2). Skipped on
  // the alreadyCheckedIn branch above: nothing happened just now.
  pingGymLinkCheckedIn(customerId, gymId);

  return { attendanceId: record.id, checkedInAt: record.checkedInAt, alreadyCheckedIn: false };
}

// Records when a linked member leaves for the day — the mirror of
// memberCheckIn. No lat/lng: check-out is meaningful from anywhere (the
// member may already be walking out), so there's no geofence to verify.
// There must be a same-day check-in to check out of; otherwise it's a 400
// (the app's toggle only offers "Check out" while checked in, so this is a
// belt-and-braces guard against a stale/mismatched client).
export async function memberCheckOut(gymId, customerId) {
  // No "still linked to this gym" check: today's check-in row at this gym is
  // the proof that matters, and requiring the link stranded anyone who left
  // the gym (or switched persona) mid-session — checked in with no way out.
  // Stamp checkedOutAt on today's attendance row.
  const todayString = todayDateStringIST();
  const existing = await prisma.memberAttendance.findUnique({
    where: { customerId_gymId_date: { customerId, gymId, date: todayString } },
  });
  if (!existing) {
    throw { status: 400, error: "You haven't checked in at this gym today", code: 'NOT_CHECKED_IN' };
  }
  if (existing.checkedOutAt) {
    return { attendanceId: existing.id, checkedInAt: existing.checkedInAt, checkedOutAt: existing.checkedOutAt, alreadyCheckedOut: true };
  }
  const record = await prisma.memberAttendance.update({
    where: { id: existing.id },
    data: { checkedOutAt: new Date() },
  });
  // The in-app button proves nothing about where the person is, so it closes the
  // visit on the live view but is not the scan that releases workout coins.
  recordPresence({ gymId, customerId, kind: 'out', source: 'member', method: 'tap' });

  return { attendanceId: record.id, checkedInAt: record.checkedInAt, checkedOutAt: record.checkedOutAt, alreadyCheckedOut: false };
}

// Attendance history for a linked member — returns all their attendance
// records (no wallet/debit, no booking coupling).
export async function getMemberAttendance(customerId) {
  const records = await prisma.memberAttendance.findMany({
    where: { customerId },
    orderBy: { checkedInAt: 'desc' },
  });
  const gymIds = [...new Set(records.map((r) => r.gymId))];
  const gymNameById = {};
  if (gymIds.length > 0) {
    try {
      await Promise.all(
        gymIds.map(async (id) => {
          const res = await axios.get(`${GYM_SERVICE_URL}/internal/${id}`, await internalHeadersFor(GYM_SERVICE_URL));
          const g = res.data?.data || res.data;
          gymNameById[id] = g?.name ?? null;
        })
      );
    } catch (_) {
      // Best-effort gym name resolution — a failure shouldn't block the list.
    }
  }
  return records.map((r) => ({
    id: r.id,
    gymId: r.gymId,
    gymName: gymNameById[r.gymId] ?? null,
    date: r.date,
    checkedInAt: r.checkedInAt,
    checkedOutAt: r.checkedOutAt ?? null,
  }));
}

// ─── Attendance leaderboard: per-gym, opt-out, ranked by composite score ────
// Ranks by the 70/20/10 score from attendanceScoreService.js (verified
// presence at THIS gym via challenge-service's AttendanceEventLog trust
// ladder, steps from health-service's DailyActivityMetric, recent-week
// bonus), with check-in day count as the tie-break. The MemberAttendance
// rows are still the source for `checkIns` (the one-per-customer-gym-day
// record memberCheckIn self-check-in / partner-verify writes) — the score
// layers proof-of-presence weight on top of that same presence. On by default
// (User.leaderboardOptIn, auth-service, default true); users who opted out
// are excluded from the visible list entirely rather than shown anonymized.
// Three windows, all reading the same underlying rows:
// weekly/monthly reset (filtered by date), all-time never does (no filter).
// Both cross-service feeds are best-effort: a down challenge-service or
// health-service silently degrades the score to whatever it can still see
// (check-ins + steps, or check-ins alone) rather than failing the board.
const LEADERBOARD_TOP_N = 50;
// Internal read of the two score feeds. Each defaults to graceful degradation
// (return []) so a flaky sibling never takes the whole leaderboard down.
async function fetchGymAttendanceEvents(gymId, fromUtc) {
  try {
    const res = await axios.get(`${CHALLENGE_SERVICE_URL}/internal/attendance-events`, {
      params: { gymId, from: fromUtc.toISOString() },
      ...(await internalHeadersFor(CHALLENGE_SERVICE_URL)),
    });
    return res.data?.data ?? [];
  } catch (_) {
    return [];
  }
}

async function fetchDailyActivityRows(userIds, fromKey, toKey) {
  if (userIds.length === 0) return [];
  try {
    const res = await axios.get(`${HEALTH_SERVICE_URL}/internal/daily-activity`, {
      params: { ids: userIds.join(','), from: fromKey, to: toKey },
      ...(await internalHeadersFor(HEALTH_SERVICE_URL)),
    });
    return res.data?.data ?? [];
  } catch (_) {
    return [];
  }
}

function currentWeekStartIST() {
  const todayString = todayDateStringIST();
  const todayMs = new Date(`${todayString}T00:00:00+05:30`).getTime();
  const dayOfWeek = new Date(todayMs + IST_OFFSET_MS).getUTCDay(); // 0=Sun..6=Sat in IST
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const mondayMs = todayMs - daysSinceMonday * 24 * 60 * 60 * 1000;
  return new Date(mondayMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

async function checkInCountsByCustomer(gymId, window) {
  const todayString = todayDateStringIST();
  const dateFilter = window === 'weekly'
    ? { gte: currentWeekStartIST() }
    : window === 'monthly'
      ? { gte: `${todayString.slice(0, 7)}-01` }
      : undefined; // 'all' -- lifetime, no filter

  const rows = await prisma.memberAttendance.groupBy({
    by: ['customerId'],
    where: { gymId, ...(dateFilter ? { date: dateFilter } : {}) },
    _count: { _all: true },
  });
  return rows
    .map((r) => ({ customerId: r.customerId, checkIns: r._count._all }))
    .sort((a, b) => b.checkIns - a.checkIns);
}

export async function getGymLeaderboard(gymId, window, requestingCustomerId) {
  const validWindow = ['weekly', 'monthly', 'all'].includes(window) ? window : 'all';
  const allRows = await checkInCountsByCustomer(gymId, validWindow);

  // Always include the requester even at 0 check-ins, so "where would I
  // rank" works before their first visit.
  const customerIds = [...new Set([...allRows.map((r) => r.customerId), requestingCustomerId])];
  let userById = {};
  try {
    const res = await axios.post(
      `${AUTH_SERVICE_URL}/internal/users/batch`,
      { ids: customerIds },
      await internalHeadersFor(AUTH_SERVICE_URL),
    );
    const users = res.data?.data || [];
    userById = Object.fromEntries(users.map((u) => [u.id, u]));
  } catch (_) {
    // Opt-in can't be verified -- safer to show nobody than to guess.
    return { window: validWindow, entries: [], me: { rank: null, checkIns: 0, optedIn: false } };
  }

  // A gym's board ranks its current members. Reading it stays open (the gym
  // detail screen shows it to anyone browsing, with other people as initials
  // only). Older auth-services don't send linkedGymId on the batch — skip the
  // rule then rather than emptying every board.
  const membershipKnown = Object.values(userById).some((u) => 'linkedGymId' in u);
  const isMember = (id) => !membershipKnown || Number(userById[id]?.linkedGymId) === Number(gymId);

  // Score feeds for the same window the board shows (weekly=7 / monthly=30 /
  // all=90), across everyone who could appear + the requester.
  const { startKey, startUtc } = scoreWindow(new Date(), validWindow);
  const todayKey = todayDateStringIST();
  const [eventRows, activityRows] = await Promise.all([
    fetchGymAttendanceEvents(gymId, startUtc),
    fetchDailyActivityRows(customerIds, startKey, todayKey),
  ]);
  const scores = computeScores({
    gymId,
    attendanceEvents: eventRows,
    dailyActivityRows: activityRows,
    userIds: customerIds,
    window: validWindow,
  });

  const ranked = allRows
    // Ex-members (left, removed, or switched persona) keep their attendance
    // history but no longer rank on the gym's board.
    .filter((r) => userById[r.customerId]?.leaderboardOptIn === true && isMember(r.customerId))
    .map((r) => {
      const s = scores[r.customerId] ?? { score: 0, attendance: 0, steps: 0, recent: 0 };
      return {
        customerId: r.customerId,
        checkIns: r.checkIns,
        score: s.score,
        attendanceScore: s.attendance,
        stepsScore: s.steps,
        recentScore: s.recent,
      };
    })
    .sort((a, b) => b.score - a.score || b.checkIns - a.checkIns)
    .map((r, i) => ({
      rank: i + 1,
      customerId: r.customerId,
      // Others as initials only, no photo; own row keeps name + photo.
      ...leaderboardIdentity(userById[r.customerId], Number(r.customerId) === Number(requestingCustomerId)),
      checkIns: r.checkIns,
      score: r.score,
      attendanceScore: r.attendanceScore,
      stepsScore: r.stepsScore,
      recentScore: r.recentScore,
    }));

  // The requester's own position within that same opted-in ranking, computed
  // whether or not they're actually opted in -- so someone deciding whether
  // to opt in can see where they'd land first. Ranked the same way entries
  // are: score desc, check-ins as the tie-break.
  const myScores = scores[requestingCustomerId] ?? { score: 0, attendance: 0, steps: 0, recent: 0 };
  const myCheckIns = allRows.find((r) => r.customerId === requestingCustomerId)?.checkIns ?? 0;
  const strictlyAbove = ranked.filter(
    (r) => r.score > myScores.score || (r.score === myScores.score && r.checkIns > myCheckIns),
  ).length;
  const myListedRank = ranked.findIndex((r) => r.customerId === requestingCustomerId) + 1;
  const myRank = myListedRank || strictlyAbove + 1;

  // Per-criterion ranks within the same opted-in population -- "where do I
  // stand on attendance alone / steps alone / recent-week alone". Ranked by
  // each component (score desc, check-ins as the tie-break), the user found
  // whether or not they're opted in, never invited.
  const CRITERIA = ['attendance', 'steps', 'recent'];
  const meRanks = {};
  for (const key of CRITERIA) {
    const keyScore = `${key}Score`;
    const myCriterionScore = myScores[key];
    const byCriterion = [...ranked].sort(
      (a, b) => b[keyScore] - a[keyScore] || b.checkIns - a.checkIns,
    );
    const myIndex = byCriterion.findIndex((r) => r.customerId === requestingCustomerId) + 1;
    const strictlyAboveCriterion = byCriterion.filter(
      (r) => r[keyScore] > myCriterionScore || (r[keyScore] === myCriterionScore && r.checkIns > myCheckIns),
    ).length;
    meRanks[key] = {
      rank: myIndex || strictlyAboveCriterion + 1,
      score: myCriterionScore,
    };
  }

  return {
    window: validWindow,
    windowDays: windowDaysFor(validWindow),
    entries: ranked.slice(0, LEADERBOARD_TOP_N),
    me: {
      rank: myRank,
      checkIns: myCheckIns,
      score: myScores.score,
      attendanceScore: myScores.attendance,
      stepsScore: myScores.steps,
      recentScore: myScores.recent,
      ranks: meRanks,
      optedIn: userById[requestingCustomerId]?.leaderboardOptIn === true,
    },
  };
}

// --- Non-partner gym check-in (2026-09-18) ----------------------------------

// Same radius as the customer self-check-in against a partner gym. Kept as its
// own constant rather than shared so the two can diverge: a partner gym's
// coordinates were entered by its owner and verified during approval, while an
// unclaimed gym's come from a Google Places pin nobody has checked.
const INDEPENDENT_CHECKIN_RADIUS_METERS = 300;

/// A customer checking in at a gym Phool Gobhi has no partnership with.
///
/// No Booking is created or touched: there is no slot, no price, no capacity
/// and no partner to pay. GPS inside the geofence is the entire proof, which is
/// weaker than a partner's QR scan and deliberately so — the alternative for
/// this user is no record at all.
///
/// [unclaimedGymId] is a gym-service UnclaimedGym id, NOT a Gym id. The two
/// live in separate id spaces; `source` on the emitted attendance event is
/// what tells a later reader which table to resolve gymId against.
export async function independentCheckIn(customerId, unclaimedGymId, lat, lng) {
  try {
    let gym;
    try {
      const res = await axios.get(
        `${GYM_SERVICE_URL}/internal/unclaimed-gyms/${unclaimedGymId}`,
        await internalHeadersFor(GYM_SERVICE_URL)
      );
      gym = res.data?.data || res.data;
    } catch (_) {
      throw { status: 404, error: 'Gym not found' };
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || gym?.lat == null || gym?.lng == null) {
      throw { status: 400, error: 'Location is required to check in', code: 'LOCATION_REQUIRED' };
    }
    if (distanceMeters(lat, lng, gym.lat, gym.lng) > INDEPENDENT_CHECKIN_RADIUS_METERS) {
      throw {
        status: 400,
        error: `You need to be at ${gym.name} to check in`,
        code: 'TOO_FAR',
      };
    }

    const date = todayDateStringIST();

    // Checking in twice in a day is a normal thing for a person to do (they
    // reopened the app, the first tap looked like it failed). It is not an
    // error and must not read as one — return the existing row and let the UI
    // say "you're already checked in today".
    const existing = await prisma.independentCheckIn.findUnique({
      where: { customerId_unclaimedGymId_date: { customerId, unclaimedGymId, date } },
    });
    if (existing) {
      return { checkIn: existing, alreadyCheckedIn: true };
    }

    let checkIn;
    try {
      checkIn = await prisma.independentCheckIn.create({
        // lat/lng are verified above and deliberately not persisted — see
        // the IndependentCheckIn model comment.
        data: { customerId, unclaimedGymId, date },
      });
    } catch (err) {
      // Two taps racing each other land here (P2002 on the unique index).
      // Same outcome as the read above — the day is already recorded.
      if (err?.code === 'P2002') {
        const row = await prisma.independentCheckIn.findUnique({
          where: { customerId_unclaimedGymId_date: { customerId, unclaimedGymId, date } },
        });
        return { checkIn: row, alreadyCheckedIn: true };
      }
      throw err;
    }

    // Only on a genuinely new check-in, so a duplicate tap can't inflate a
    // streak. Fire-and-forget, like every other attendance emission here.
    recordAttendanceEvent({
      userId: customerId,
      bookingId: null,
      memberAttendanceId: null,
      gymId: unclaimedGymId,
      attendedAt: checkIn.checkedInAt,
      source: 'independent_gym_geofence',
      idempotencyKey: `independent-${checkIn.id}`,
    });

    track('independent_checkin', customerId, {
      unclaimed_gym_id: unclaimedGymId,
      date,
    });

    return { checkIn, alreadyCheckedIn: false };
  } catch (err) {
    if (err.error) throw err;
    throw { status: 500, error: err.message || 'Server error', cause: err };
  }
}

/// This customer's own non-partner check-in history, newest first.
export async function listIndependentCheckIns(customerId, { limit = 60 } = {}) {
  return prisma.independentCheckIn.findMany({
    where: { customerId },
    orderBy: { checkedInAt: 'desc' },
    take: Math.min(Math.max(limit, 1), 200),
  });
}

// Coach-journey B3: which customers have ever checked in at an unclaimed
// gym. Internal only — gym-service's unclaimed-gym-claimed hook (B6) passes
// this list to auth-service so those customers get the "your gym joined,
// book it properly" prompt when the place becomes a partner gym.
export async function getUnclaimedGymCustomerIds(unclaimedGymId) {
  const rows = await prisma.independentCheckIn.findMany({
    where: { unclaimedGymId },
    distinct: ['customerId'],
    select: { customerId: true },
  });
  return rows.map((r) => r.customerId);
}

// Gobhi-only companion for the admin portal's unclaimed-gym claim queue: how
// many distinct customers ever checked in there. Returns null under 5 —
// "4 people" would identify them just as well as a list would, so small
// counts stay unsaid (the same k-anonymity idea as the public attendance
// stats, which expose no small-number breakdowns either).
export async function getUnclaimedGymPeopleCount(unclaimedGymId) {
  const count = await prisma.independentCheckIn.findMany({
    where: { unclaimedGymId },
    distinct: ['customerId'],
    select: { customerId: true },
  });
  return count.length < 5 ? null : count.length;
}

// ---- Daily partner briefing (9am IST push) -------------------------------
//
// The product principle behind this: deeper insight isn't more charts, it's
// computed conclusions that arrive without being asked. A gym owner who
// never opens the app still hears "yesterday: ₹1,240 · 14 check-ins" every
// morning. The message is intentionally two short facts + one optional
// pattern — never three sentences, never a metric without a word.

const BRIEFING_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function briefingHourLabel(hour) {
  return hour === 0 ? '12am' : hour < 12 ? `${hour}am` : hour === 12 ? '12pm' : `${hour - 12}pm`;
}

/// Pure: compose the briefing body from the facts. Exported for tests.
/// revenue = gross bookings completed yesterday (₹, what members paid);
/// checkins = verified attendance events yesterday (bookings attended +
/// bare QR/link member check-ins); peak = { weekday, hour, count } | null
/// from the last-30-day weekday-hour pattern.
export function composeDailyBriefing({ revenue, checkins, peak }) {
  const facts = [];
  if (revenue > 0) facts.push(`₹${Math.round(revenue)} in bookings`);
  if (checkins > 0) facts.push(`${checkins} check-in${checkins === 1 ? '' : 's'}`);
  if (!facts.length) {
    return 'No check-ins yesterday — share your gym to fill today.';
  }
  let body = `Yesterday: ${facts.join(' · ')}`;
  if (peak && peak.count > 0) {
    body += `. Busiest: ${BRIEFING_WEEKDAYS[peak.weekday]} ${briefingHourLabel(peak.hour)}`;
  }
  return body;
}

/// Send the daily briefing to every gym with any booking activity in the
/// last 30 days (a truly dead gym doesn't want a daily reminder of that).
/// Called by POST /internal/daily-briefing (Cloud Scheduler, 9am IST).
/// Best-effort per gym: one gym's failure never blocks the rest.
const BRIEFING_GYM_BATCH_SIZE = 200;
const BRIEFING_PUSH_CONCURRENCY = 8;

async function loadDailyBriefingStats(gymIds, yesterdayIST, heatmapDates) {
  const gyms = { gymId: { in: gymIds } };
  const yesterday = { ...gyms, date: yesterdayIST };
  const [revenue, bookings, members, heatmap] = await Promise.all([
    prisma.booking.groupBy({ by: ['gymId'], where: { ...yesterday, status: 'completed' }, _sum: { amount: true } }),
    prisma.booking.groupBy({ by: ['gymId'], where: { ...yesterday, attendedAt: { not: null } }, _count: true }),
    prisma.memberAttendance.groupBy({ by: ['gymId'], where: yesterday, _count: true }),
    prisma.booking.groupBy({
      by: ['gymId', 'date', 'startTime'],
      where: { ...gyms, date: heatmapDates, attendedAt: { not: null } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      _count: true,
    }),
  ]);
  const stats = new Map(gymIds.map((id) => [id, { revenue: 0, checkins: 0, heatmap: [] }]));
  for (const row of revenue) stats.get(row.gymId).revenue = row._sum.amount ?? 0;
  for (const row of bookings) stats.get(row.gymId).checkins += row._count;
  for (const row of members) stats.get(row.gymId).checkins += row._count;
  for (const row of heatmap) stats.get(row.gymId).heatmap.push(row);
  return stats;
}

export async function sendDailyBriefings() {
  const yesterdayIST = new Date(Date.now() + IST_OFFSET_MS - 24 * 60 * 60 * 1000)
    .toISOString().split('T')[0];
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const activeGyms = await prisma.booking.groupBy({
    by: ['gymId'],
    where: { createdAt: { gte: since } },
  });

  let sent = 0;
  const failures = [];
  const heatmapDates = attendanceHeatmapDateRange(30);
  for (let start = 0; start < activeGyms.length; start += BRIEFING_GYM_BATCH_SIZE) {
    const gymIds = activeGyms.slice(start, start + BRIEFING_GYM_BATCH_SIZE).map(({ gymId }) => gymId);
    let stats;
    try {
      stats = await loadDailyBriefingStats(gymIds, yesterdayIST, heatmapDates);
    } catch (err) {
      for (const gymId of gymIds) failures.push({ gymId, error: err.message });
      continue;
    }

    let next = 0;
    await Promise.all(Array.from({ length: Math.min(gymIds.length, BRIEFING_PUSH_CONCURRENCY) }, async () => {
      while (next < gymIds.length) {
        const gymId = gymIds[next++];
        try {
          const { revenue, checkins, heatmap } = stats.get(gymId);
          let peak = null;
          for (const cell of formatAttendanceHeatmap(heatmap).weekdayHourPattern) {
            if (!peak || cell.count > peak.count) peak = cell;
          }
          const body = composeDailyBriefing({ revenue, checkins, peak });
          if (await sendPartnerPush(gymId, 'Your gym yesterday', body, { type: 'daily_briefing' })) sent++;
        } catch (err) {
          failures.push({ gymId, error: err.message });
        }
      }
    }));
  }
  return { sent, gyms: activeGyms.length, failures };
}
