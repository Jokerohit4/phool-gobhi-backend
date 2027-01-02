import { warnFailure } from '../utils/logger.js';
import { hash, compare } from 'bcrypt';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import { generateAccessToken } from '../utils/generateTokens.js';
import { issueRefreshFamily, rotate as rotateRefreshToken, revokeByToken } from './refreshTokenService.js';
import { VALID_ROLES, VALID_TYPES, VALID_GOBHI_TYPES, ROLES, VALID_ACCOUNT_COHORTS } from '../constants/userEnums.js';
import { ERROR_MESSAGES } from '../constants/errorMessages.js';
import { track } from '../utils/analytics.js';
import { googleIdTokenHeader } from '../utils/googleIdToken.js';
import { notifyUser } from '../utils/notifyUser.js';
import { eraseUserAcrossServices } from '../utils/eraseAcrossServices.js';
import { archiveUserAcrossServices } from '../utils/archiveAcrossServices.js';
import { archiveUserAccount } from './accountArchiveService.js';
import { loadOtpProvider, isSkipAllowlisted } from './otpProviderService.js';
import { linkGym } from './gymLinkService.js';
import { isLinkablePartnerGym } from './gymLookup.js';
import redis from '../utils/redisClient.js';

// A public join URL is a membership claim, not approval. Failure to create a
// request must not prevent an otherwise valid OTP login.
async function requestJoinAtLogin(userId, gymId) {
  try { return await linkGym(prisma, userId, gymId, 'qr_request'); }
  catch (err) {
    if (['SELF_LINK_BLOCKED', 'SELF_LINK_LIMIT'].includes(err.errorCode)) return null;
    throw err;
  }
}

const SKIP_OTP_CODE = '123456';
const OTP_MAX_ATTEMPTS = 5;
const OTP_EXPIRY_SECONDS = 300; // 5 minutes
// The attempts counter must expire or it is a permanent lockout, not a
// per-OTP one: nothing else ever deletes `otp_attempts:<phone>` on a
// success path that was reached without the counter being reset, and a
// fresh send-otp used to leave it in place. Bound it to the OTP lifetime.
const OTP_ATTEMPTS_TTL_SECONDS = 300;


// Constant-time string compare — a plain !== on a guessable secret (an OTP
// code here) leaks a timing signal proportional to how many leading
// characters matched. Low-risk in practice (bounded by the OTP's 5-minute
// lifetime, the gateway's per-IP rate limit, and now OTP_MAX_ATTEMPTS below),
// but cheap to close outright rather than rely solely on those.
function safeCompareStrings(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const GYM_SERVICE_URL = process.env.GYM_SERVICE_URL || 'http://gym-service:5004';
const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://booking-service:5005';
const WALLET_SERVICE_URL = process.env.WALLET_SERVICE_URL || 'http://wallet-service:5003';

// Best-effort onboarding summary for a partner, fetched from gym-service. Lets
// the partner app route on login (dashboard vs. resume onboarding) from the
// server's source of truth — gym existence — instead of trusting local state.
// Returns null if gym-service is unreachable so the app can fall back gracefully.
async function fetchPartnerGymSummary(partnerId) {
  try {
    const res = await fetch(`${GYM_SERVICE_URL}/internal/partner/${partnerId}/summary`, {
      headers: {
        'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
        ...(await googleIdTokenHeader(GYM_SERVICE_URL)),
      },
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body.data || null;
  } catch (err) {
    console.error('fetchPartnerGymSummary error:', err.message);
    return null;
  }
}

// Verifies the requesting partner actually owns gymId before this service
// hands back gym-scoped data (the member roster) — same posture as
// booking-service's assertPartnerOwnsGym / wallet-service's ownership checks,
// duplicated per-service rather than shared since these are independent
// microservices with no shared code layer.
export async function assertPartnerOwnsGym(gymId, partnerId) {
  const gym = await fetchGymInternal(gymId);
  if (!gym || gym.partnerId !== partnerId) throw { status: 403, error: 'Forbidden' };
  return gym;
}

// Gym-service's internal read of one gym. Throws 404 when it cannot be fetched,
// so callers that only want to notify the owner can catch and carry on.
export async function fetchGymInternal(gymId) {
  let gym;
  try {
    const res = await fetch(`${GYM_SERVICE_URL}/internal/${gymId}`, {
      headers: {
        'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
        ...(await googleIdTokenHeader(GYM_SERVICE_URL)),
      },
    });
    if (!res.ok) throw new Error('not ok');
    const body = await res.json();
    gym = body.data || body;
  } catch (_) {
    throw { status: 404, error: 'Gym not found' };
  }
  return gym;
}

// Both activity lookups must succeed before the sweep claims any reminders.
async function fetchCustomerIdsWithActivity(serviceUrl, path, customerIds) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${serviceUrl}${path}`, {
        method: 'POST',
        headers: {
          'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
          'Content-Type': 'application/json',
          ...(await googleIdTokenHeader(serviceUrl)),
        },
        body: JSON.stringify({ customerIds }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!Array.isArray(body.data) || !body.data.every(Number.isInteger)) throw new Error('Invalid activity response');
      return body.data;
    } catch (err) {
      if (attempt === 1) throw new Error(`Activity lookup failed for ${path}`, { cause: err });
    }
  }
}

const REENGAGEMENT_AFTER_DAYS = Number(process.env.REENGAGEMENT_AFTER_DAYS) || 3;
// Caps how many candidates one sweep run processes — if there's ever a
// backlog bigger than this, the oldest-signed-up candidates (ordered by
// createdAt) get resolved first, and the rest wait for tomorrow's run
// rather than the sweep growing unbounded in a single invocation.
const REENGAGEMENT_BATCH_SIZE = 500;
const REENGAGEMENT_CLAIM_MS = 15 * 60 * 1000;

// Attendance-SaaS wedge: nudges a gym-linked signup who has shown no
// activity (no completed booking, no subscription purchase) N days after
// registering. A short-lived claim prevents concurrent sends and lets a
// later sweep recover if an instance stops before settling the claim.
// Runs on a schedule (see .github/workflows), not on-demand.
export async function runAttendanceSaasReengagementSweepService() {
  const now = Date.now();
  const cutoff = new Date(now - REENGAGEMENT_AFTER_DAYS * 24 * 60 * 60 * 1000);
  const pending = {
    linkedGymId: { not: null },
    createdAt: { lt: cutoff },
    reengagementNudgedAt: null,
    fcmToken: { not: '' },
    isActive: true,
    archivedAt: null,
    OR: [
      { reengagementClaimedAt: null },
      { reengagementClaimedAt: { lt: new Date(now - REENGAGEMENT_CLAIM_MS) } },
    ],
  };
  const candidates = await prisma.user.findMany({
    where: pending,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: REENGAGEMENT_BATCH_SIZE,
    select: { id: true, fcmToken: true, linkedGymId: true },
  });

  if (!candidates.length) return { candidates: 0, nudged: 0, alreadyActive: 0, failed: 0 };

  const customerIds = candidates.map((c) => c.id);
  const [withBooking, withSubscription] = await Promise.all([
    fetchCustomerIdsWithActivity(BOOKING_SERVICE_URL, '/internal/bookings/has-completed-batch', customerIds),
    fetchCustomerIdsWithActivity(WALLET_SERVICE_URL, '/internal/subscriptions/has-purchased-batch', customerIds),
  ]);
  const activeIds = new Set([...withBooking, ...withSubscription]);

  let nudged = 0;
  let failed = 0;
  const { count: alreadyActive } = activeIds.size
    ? await prisma.user.updateMany({
        where: { ...pending, id: { in: customerIds.filter((id) => activeIds.has(id)) } },
        data: { reengagementNudgedAt: new Date(), reengagementClaimedAt: null },
      })
    : { count: 0 };
  for (const user of candidates) {
    if (activeIds.has(user.id)) continue;
    try {
      // Claim before calling FCM so simultaneous sweeps can't both send.
      const claimedAt = new Date();
      const claim = await prisma.user.updateMany({
        where: { ...pending, id: user.id, fcmToken: user.fcmToken, linkedGymId: user.linkedGymId },
        data: { reengagementClaimedAt: claimedAt },
      });
      if (!claim.count) continue;

      const claimWhere = { id: user.id, reengagementClaimedAt: claimedAt };
      const outcome = await notifyUser(user.fcmToken, {
        title: "Don't lose your streak!",
        body: 'Check in at your gym on Phool Gobhi to keep your attendance on record.',
        data: { type: 'attendance_saas_reengagement' },
      }, { recipientId: user.id, recipientRole: 'customer' });
      if (outcome !== 'sent') {
        const cleared = outcome === 'invalid-token'
          ? await prisma.user.updateMany({
            where: { ...claimWhere, fcmToken: user.fcmToken },
            data: { reengagementClaimedAt: null, fcmToken: '' },
          })
          : null;
        if (!cleared?.count) {
          await prisma.user.updateMany({ where: claimWhere, data: { reengagementClaimedAt: null } });
        }
        failed++;
        continue;
      }
      await prisma.user.updateMany({
        where: claimWhere,
        data: { reengagementNudgedAt: new Date(), reengagementClaimedAt: null },
      });
      nudged++;
      track('attendance_saas_reengagement_sent', user.id, {
        linked_gym_id: user.linkedGymId,
        had_fcm_token: true,
      });
    } catch (err) {
      failed++;
      console.error(`Reengagement sweep failed for user ${user.id}:`, err.message);
    }
  }

  return { candidates: candidates.length, nudged, alreadyActive, failed };
}

// Attendance-SaaS monthly bill: count of people (not GymLink rows) for each of the given
// gyms whose *qualifying* date (in IST) falls in the month (YYYY-MM). A
// `gym_qr` link qualifies the moment it is made; a `self` link only counts in
// the month it becomes an approved membership — the later of its first verified
// check-in, gym approval, or 7 days after the link — and only if the link was still active at
// that point (removed-before-qualifying never counts). Counts by qualifying
// date, not by linkedAt, so a self-link made in September that only earns its
// first check-in in October bills October. Returns a map of gymId -> count; a
// gym with no qualifiers is simply absent, so callers should default missing
// keys to 0.
const SELF_LINK_QUALIFY_MS = 7 * 24 * 60 * 60 * 1000;
// A member who leaves and comes back to the same gym within this window is
// the same membership, not a new join: persona switching makes leave/rejoin
// cheap, and the bill must count people joining, not link rows.
const REJOIN_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export async function countGymJoinedUsersByMonthService(gymIds, month) {
  const { start, end } = istMonthRange(month);
  const earliestLinkQualifyingByAge = new Date(start.getTime() - SELF_LINK_QUALIFY_MS);
  const latestLinkQualifyingByAge = new Date(end.getTime() - SELF_LINK_QUALIFY_MS);
  const links = await prisma.gymLink.findMany({
    where: {
      gymId: { in: gymIds },
      OR: [
        { source: 'gym_qr', linkedAt: { gte: start, lt: end } },
        {
          source: 'self',
          linkedAt: { lt: latestLinkQualifyingByAge },
          firstVerifiedCheckinAt: { lt: end },
          approvedAt: { lt: end },
          OR: [
            { linkedAt: { gte: earliestLinkQualifyingByAge } },
            { firstVerifiedCheckinAt: { gte: start } },
            { approvedAt: { gte: start } },
          ],
        },
      ],
    },
    select: { userId: true, gymId: true, source: true, linkedAt: true, firstVerifiedCheckinAt: true, approvedAt: true, removedAt: true },
  });
  const eligible = links.filter((link) => {
    if (!link.removedAt) return true;
    if (link.source === 'gym_qr') return link.removedAt >= link.linkedAt;
    return link.removedAt.getTime() >= Math.max(
      link.firstVerifiedCheckinAt.getTime(),
      link.approvedAt.getTime(),
      link.linkedAt.getTime() + SELF_LINK_QUALIFY_MS,
    );
  });
  if (!eligible.length) return {};

  const firstJoin = eligible.reduce((first, link) => Math.min(first, link.linkedAt.getTime()), Infinity);
  const earlier = await prisma.gymLink.findMany({
    where: {
      gymId: { in: [...new Set(eligible.map((link) => link.gymId))] },
      userId: { in: [...new Set(eligible.map((link) => link.userId))] },
      removedAt: { gte: new Date(firstJoin - REJOIN_GRACE_MS), lt: end },
    },
    select: { userId: true, gymId: true, linkedAt: true, removedAt: true },
  });
  const membershipsByPerson = new Map();
  for (const link of earlier) {
    const person = `${link.gymId}:${link.userId}`;
    if (!membershipsByPerson.has(person)) membershipsByPerson.set(person, []);
    membershipsByPerson.get(person).push(link);
  }

  const counted = new Set();
  const counts = {};
  for (const link of eligible) {
    const person = `${link.gymId}:${link.userId}`;
    if (counted.has(person)) continue;
    const graceStartsAt = link.linkedAt.getTime() - REJOIN_GRACE_MS;
    const isRejoin = membershipsByPerson.get(person)?.some((prior) => (
      prior.linkedAt < link.linkedAt && prior.removedAt <= link.linkedAt
      && prior.removedAt.getTime() >= graceStartsAt
    ));
    if (isRejoin) continue;
    counted.add(person);
    counts[link.gymId] = (counts[link.gymId] || 0) + 1;
  }
  return counts;
}

// Turns 'YYYY-MM' into [start, end) UTC instants for the Indian business
// month. Pure arithmetic, no tz library: IST is UTC+05:30, so the first
// instant of the 1st is `Date.UTC(y, m-1, 1)` minus 5h30m.
function istMonthRange(month) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw { status: 400, error: 'month must be YYYY-MM' };
  const [y, m] = month.split('-').map(Number);
  if (m < 1 || m > 12) throw { status: 400, error: 'month must be YYYY-MM' };
  const start = new Date(Date.UTC(y, m - 1, 1) - 5.5 * 60 * 60 * 1000);
  const end = new Date(Date.UTC(y, m, 1) - 5.5 * 60 * 60 * 1000);
  return { start, end };
}

export async function signupService({ name, email, password, role, type, gobhiType }) {
  // Validate role and type
  if (!VALID_ROLES.includes(role)) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_ROLE.message, errorCode: ERROR_MESSAGES.INVALID_ROLE.code };
  }
  if (!VALID_TYPES.includes(type)) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_TYPE.message, errorCode: ERROR_MESSAGES.INVALID_TYPE.code };
  }
  // If role is gobhi, validate gobhiType
  if (role === ROLES.GOBHI) {
    if (!VALID_GOBHI_TYPES.includes(gobhiType)) {
      throw { status: 400, error: ERROR_MESSAGES.INVALID_GOBHI_TYPE.message, errorCode: ERROR_MESSAGES.INVALID_GOBHI_TYPE.code };
    }
  }
  try {
    const hashed = await hash(password, 10);
    const user = await prisma.user.create({
      data: {
        name,
        email,
        password: hashed,
        role,
        type,
        gobhiType: role === ROLES.GOBHI ? gobhiType : null,
        updatedAt: new Date(), // Explicitly set updatedAt
      },
    });
    const accessToken = generateAccessToken(user.id, user.role, user.type);
    const refreshToken = await issueRefreshFamily(user.id);
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        type: user.type,
        gobhiType: user.gobhiType,
      },
    };
  } catch (err) {
    if (err.name === 'PrismaClientInitializationError') {
      throw { status: 500, error: ERROR_MESSAGES.SERVER_ERROR.message, errorCode: ERROR_MESSAGES.SERVER_ERROR.code, cause: err };
    }

    // Prisma unique constraint violation error code is 'P2002'
    if (err.code === 'P2002') {
      const targetFields = err.meta?.target || [];
      const isEmailError = Array.isArray(targetFields) && (
        targetFields.includes('email') ||
        targetFields.some(field => String(field).toLowerCase().includes('email'))
      );

      if (isEmailError) {
        console.error('Signup error: Email already exists');
        throw { status: 400, error: ERROR_MESSAGES.EMAIL_EXISTS.message, errorCode: ERROR_MESSAGES.EMAIL_EXISTS.code };
      }

      // Any unique constraint violation
      console.error('Signup error: Unique constraint violation');
      throw { status: 400, error: ERROR_MESSAGES.EMAIL_EXISTS.message, errorCode: ERROR_MESSAGES.EMAIL_EXISTS.code };
    }

    throw {
      status: 400,
      cause: err,
      error: ERROR_MESSAGES.USER_EXISTS_OR_INVALID.message,
      errorCode: ERROR_MESSAGES.USER_EXISTS_OR_INVALID.code,
      originalError: {
        code: err.code,
        message: err.message,
        name: err.name,
      }
    };
  }
}

export async function loginService({ email, password }) {
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    // Uniform 401 for unknown user / missing hash / wrong password (no account
    // enumeration; a null hash on an OTP-only account never throws).
    const isMatch = user && typeof user.password === 'string' && typeof password === 'string'
      ? await compare(password, user.password)
      : false;
    if (!isMatch) throw { status: 401, error: ERROR_MESSAGES.INVALID_CREDENTIALS.message, errorCode: ERROR_MESSAGES.INVALID_CREDENTIALS.code };
    if (!user.isActive) throw { status: 403, error: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.message, errorCode: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.code };
    const accessToken = generateAccessToken(user.id, user.role, user.type);
    const refreshToken = await issueRefreshFamily(user.id);
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        type: user.type,
        gobhiType: user.gobhiType,
      },
    };
  } catch (err) {
    if (err.name === 'PrismaClientInitializationError') {
      throw { status: 500, error: ERROR_MESSAGES.SERVER_ERROR.message, errorCode: ERROR_MESSAGES.SERVER_ERROR.code, cause: err };
    }
    if (err.status && err.errorCode) throw err;
    throw { status: 500, error: ERROR_MESSAGES.SERVER_ERROR.message, errorCode: ERROR_MESSAGES.SERVER_ERROR.code, cause: err };
  }
}

// Account deletion = erasure across the whole platform, not just this
// service. Until this was wired, deleting an account removed exactly one
// row (the User below) and left the person's buddy profile, private chat
// messages, uploaded photos, gym check-in history, coin ledger, streaks and
// health data intact in four other services — reachable by user id forever.
//
// Order matters and is deliberate: **downstream first, identity last.**
// Deleting the User row first would strand that data with nothing left to
// look it up by, making it both undeletable and undiscoverable. So if any
// downstream service fails, the account survives and the whole operation can
// simply be retried — a user who is still able to press "delete" again is a
// far better failure mode than silently orphaned personal data.
// How "delete my account" behaves, set by ACCOUNT_DELETION_MODE:
//   archive (default) — retain everything. The account is closed and neutralised in
//                       place, the person disappears from everyone else's view, and
//                       signing in again makes a brand-new user. See
//                       accountArchiveService.
//   erase             — the original behaviour: erase across services, then delete
//                       the User row.
// Archive is the default pending legal advice on what must actually be deleted;
// flipping the variable to `erase` restores hard deletion with no code change.
export function accountDeletionMode() {
  return String(process.env.ACCOUNT_DELETION_MODE || 'archive').trim().toLowerCase() === 'erase' ? 'erase' : 'archive';
}

// Closing an account in archive mode. Same order as erasure: hide the person from
// other users FIRST, neutralise the identity LAST, so a failure in between leaves
// an account that can simply be retried (every step is idempotent).
async function archiveAccount(userId) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw { status: 404, error: 'User not found', errorCode: 'USER_NOT_FOUND' };
  if (user.archivedAt) return { message: 'User deleted', archived: true };

  const hidden = await archiveUserAcrossServices(userId);
  if (!hidden.ok) {
    console.error('deleteUserService: refusing to archive the account —', hidden.failures);
    throw {
      status: 502,
      error: 'Could not close your account right now. Nothing was changed — please try again.',
      errorCode: 'ARCHIVE_INCOMPLETE',
      failedServices: hidden.failures.map((f) => f.service),
    };
  }
  await archiveUserAccount(prisma, user);
  return { message: 'User deleted', archived: true };
}

export async function eraseExploreData(userId) {
  await prisma.$transaction(exploreErasureOperations(userId));
}

function exploreErasureOperations(userId) {
  return [
    prisma.exploreReceiptEvent.deleteMany({ where: { userId } }),
    prisma.exploreClaim.deleteMany({ where: { userId } }),
    prisma.exploreLocationReceipt.deleteMany({ where: { userId } }),
    prisma.exploreRewardReceipt.deleteMany({ where: { userId } }),
    prisma.exploreProgress.deleteMany({ where: { userId } }),
  ];
}

export async function eraseAccount(userId) {
  const erasure = await eraseUserAcrossServices(userId);
  if (!erasure.ok) {
    console.error('deleteUserService: refusing to delete User row —', erasure.failures);
    throw {
      status: 502,
      error: 'Could not delete all of your data right now. Please try again.',
      errorCode: 'ERASURE_INCOMPLETE',
      failedServices: erasure.failures.map((f) => f.service),
    };
  }

  // Remove auth-owned records and identity atomically. Referrals keep their
  // accounts and lose only the link to this user.
  await prisma.$transaction([
    ...exploreErasureOperations(userId),
    prisma.refreshToken.deleteMany({ where: { userId } }),
    prisma.savedAddress.deleteMany({ where: { userId } }),
    prisma.partnerBankAccount.deleteMany({ where: { userId } }),
    prisma.appModeHistory.deleteMany({ where: { userId } }),
    prisma.gymLink.deleteMany({ where: { userId } }),
    prisma.gymMemberRecord.deleteMany({ where: { userId } }),
    prisma.gymMemberPayment.deleteMany({ where: { userId } }),
    prisma.userDevice.deleteMany({ where: { userId } }),
    prisma.user.updateMany({ where: { referredByUserId: userId }, data: { referredByUserId: null } }),
    prisma.user.delete({ where: { id: userId } }),
  ]);
  return { message: 'User deleted', erased: erasure.results };
}

export async function deleteUserService(userId) {
  try {
    if (accountDeletionMode() === 'archive') return await archiveAccount(userId);
    return await eraseAccount(userId);
  } catch (err) {
    if (err?.errorCode === 'ERASURE_INCOMPLETE' || err?.errorCode === 'ARCHIVE_INCOMPLETE' || err?.errorCode === 'USER_NOT_FOUND') throw err;
    if (err.name === 'PrismaClientInitializationError') {
      throw { status: 500, error: ERROR_MESSAGES.SERVER_ERROR.message, errorCode: ERROR_MESSAGES.SERVER_ERROR.code, cause: err };
    }
    throw { status: 500, error: ERROR_MESSAGES.ERROR_DELETING_USER.message, errorCode: ERROR_MESSAGES.ERROR_DELETING_USER.code, cause: err };
  }
}

export async function refreshTokenService(token) {
  if (!token) throw { status: 401, error: ERROR_MESSAGES.NO_REFRESH_TOKEN.message, errorCode: ERROR_MESSAGES.NO_REFRESH_TOKEN.code };
  try {
    // rotateRefreshToken verifies the JWT, looks up its RefreshToken row, and
    // either rotates it (issuing a new one) or rejects it (revoked/reused/
    // expired) — see refreshTokenService.js for the full state machine.
    let user;
    const { refreshToken } = await rotateRefreshToken(token, {
      beforeRotate: async (userId) => {
        user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) throw { status: 404, error: 'User not found', errorCode: 'USER_NOT_FOUND' };
        if (!user.isActive) throw { status: 403, error: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.message, errorCode: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.code };
      },
    });
    const accessToken = generateAccessToken(user.id, user.role, user.type);
    return { accessToken, refreshToken };
  } catch (err) {
    if (err.status) throw err;
    // A database/transaction failure is not evidence of an invalid session.
    // Mobile clients discard their saved credentials on a 401/403, so this
    // must remain retryable during a deployment or temporary DB outage.
    throw { status: 503, error: 'Unable to refresh session right now. Please try again.', errorCode: 'REFRESH_UNAVAILABLE', cause: err };
  }
}

// Explicit logout — revokes the token's whole rotation family so it (and any
// clone of it) stops working immediately, rather than waiting out its
// natural expiry. Never throws on a bad/missing token: logout should
// always succeed from the caller's point of view.
export async function logoutService(token) {
  if (token) {
    try {
      await revokeByToken(token);
    } catch (err) {
      warnFailure('logout_revocation_failed', err);
    }
  }
  return { ok: true };
}

// OTP store lives in Redis for high performance and native TTL, preventing
// database bloat and ensuring consistent verification across Cloud Run pods.

// Canonical phone key for everything in this service — OTP-store lookups,
// User.phone storage/matching, and both the OTP-store and Firebase verify
// paths — so "+919354859197", "919354859197", and "9354859197" all resolve
// to the exact same OTP entry and the exact same account. Without this, the
// two client apps (which formatted phone differently) could each reach a
// different account for the same real phone number. Returns null if the
// input isn't a valid 10-digit Indian mobile number.
export function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2)
    : digits.length === 11 && digits.startsWith('0') ? digits.slice(1)
    : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}

function normalizeToE164(phone) {
  return `91${phone}`;
}

async function sendWhatsAppOtp(phone, code) {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  if (!phoneNumberId || !accessToken || !templateName) return false;
  try {
    const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: normalizeToE164(phone),
        type: 'template',
        template: {
          name: templateName,
          language: { code: 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: code }] }],
        },
      }),
    });
    // log status only — the provider body can echo the recipient phone.
    if (!res.ok) { warnFailure('whatsapp_otp_delivery_failed', new Error('WhatsApp returned HTTP ' + res.status)); return false; }
    return true;
  } catch {
    warnFailure('whatsapp_otp_delivery_failed', new Error('WhatsApp delivery request failed'));
    return false;
  }
}

async function sendFast2SmsOtp(phone, code) {
  const apiKey = process.env.FAST2SMS_API_KEY;
  if (!apiKey) return false;
  const digits = phone.replace(/\D/g, '').slice(-10);
  // route=otp requires no DLT registration (Fast2SMS delivers it via their own
  // pre-approved template), but the message is fixed as "Your OTP: {value}" —
  // no custom/branded text or Sender ID is possible on this route.
  try {
    const res = await fetch(`https://www.fast2sms.com/dev/bulkV2?authorization=${apiKey}&route=otp&variables_values=${code}&numbers=${digits}`, {
      headers: { 'cache-control': 'no-cache' },
    });
    const body = await res.json().catch(() => null);
    // Fast2SMS sometimes returns HTTP 200 with {return:false} on logical failures
    // (e.g. account gates) — res.ok alone isn't enough to detect that.
    // Log the status only: the response body can echo the recipient phone
    // number, which is PII we should not write to Cloud Logging.
    if (!res.ok || body?.return === false) {
      warnFailure('fast2sms_otp_delivery_failed', new Error('Fast2SMS returned HTTP ' + res.status));
      return false;
    }
    return true;
  } catch {
    warnFailure('fast2sms_otp_delivery_failed', new Error('Fast2SMS delivery request failed'));
    return false;
  }
}

export async function sendOtpService(rawPhone) {
  if (!rawPhone) {
    throw { status: 400, error: ERROR_MESSAGES.PHONE_REQUIRED.message, errorCode: ERROR_MESSAGES.PHONE_REQUIRED.code };
  }
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_PHONE.message, errorCode: ERROR_MESSAGES.INVALID_PHONE.code };
  }
  // provider is the admin-configurable switch between WhatsApp/Fast2SMS,
  // Firebase, and skip (see GET /otp-config, admin-editable via
  // /otp-config/admin) — but the switch previously only advised clients
  // which path to take; this function itself would still attempt a real
  // WhatsApp/Fast2Sms send regardless. That let Fast2SMS fire (and silently
  // "succeed" per the 200 below even when delivery failed) for any caller of
  // this endpoint even while the platform is on Firebase.
  // Guard it here so "provider=firebase" is an actual guarantee, not just a
  // hint — Fast2SMS/WhatsApp are disabled while it's set.
  const provider = await loadOtpProvider();
  if (provider === 'firebase') {
    throw { status: 400, error: 'OTP delivery is handled by Firebase phone auth — use verify-firebase-token, not send-otp.', errorCode: 'FIREBASE_OTP_ONLY' };
  }

  // Skip mode resolves entirely in Postgres (the allowlist lookup below) and
  // never stores or delivers an OTP — so it must be answered BEFORE the Redis
  // rate-limit check. That check used to run first, which made a provider that
  // by design needs no OTP store hard-depend on REDIS_URL: with the env unset
  // (auth-service dev/prod secrets carry only DATABASE_URL) the lazy Redis
  // client threw and the caller got an opaque 500 "Server error" instead of
  // the skip answer — while verify-otp, whose equivalent skipBypass check runs
  // first, worked fine. Same ordering rationale as skipBypass in
  // verifyOtpService below.
  // Skip mode only bypasses the real send for phones on the allowlist.
  if (provider === 'skip') {
    if (await isSkipAllowlisted(phone)) {
      return { message: 'OTP sent successfully' };
    }
    // Anyone else while provider is "skip" (i.e. not on the allowlist) must
    // NOT get a real WhatsApp/Fast2Sms send.
    throw { status: 400, error: 'OTP delivery is handled by Firebase phone auth — use verify-firebase-token, not send-otp.', errorCode: 'FIREBASE_OTP_ONLY' };
  }

  // Rate limit check using Redis
  const lastSent = await redis.get(`otp_sent_at:${phone}`);
  if (lastSent && Date.now() - parseInt(lastSent) < 60 * 1000) {
    throw { status: 429, error: 'Please wait 60 seconds before requesting another OTP.', errorCode: 'OTP_RATE_LIMITED' };
  }
  // crypto.randomInt is a CSPRNG — an OTP must not come from Math.random
  // (predictable from enough samples; this is a login credential for ~5 min).
  const code = String(crypto.randomInt(100000, 1000000));
  
  // Store OTP and sent timestamp in Redis with TTL. Reset the attempts
  // counter too — verifying a valid OTP deletes it, but a counter left over
  // from an earlier expired/abandoned code would otherwise carry into this
  // fresh one and lock the phone out early.
  await redis.setex(`otp_code:${phone}`, OTP_EXPIRY_SECONDS, code);
  await redis.setex(`otp_sent_at:${phone}`, 60, Date.now().toString());
  await redis.del(`otp_attempts:${phone}`);
  
  if (!(await sendWhatsAppOtp(phone, code))) await sendFast2SmsOtp(phone, code);
  return { message: 'OTP sent successfully' };
}

// Human-facing labels for the cross-app role-mismatch error below — keyed on
// the account's EXISTING role (not the role the requesting app sent), since
// that's the account the phone number actually belongs to.
// Shared by both the OTP-store path (verifyOtpService) and the Firebase
// ID-token path (verifyFirebaseTokenService) — everything that happens once
// a phone number is confirmed verified, regardless of how it got verified.
// Deterministic own-code derivation — see the referralCode field's schema
// comment. Called only after the row exists (needs a real id).
function referralCodeFor(userId) {
  return `PG${userId.toString(36).toUpperCase()}`;
}

async function issueSessionForUser({ phone, name, email, role = 'customer', type = 'general', gobhiType, referralCode, linkedGymId }, client = {}) {
  if (!VALID_ROLES.includes(role)) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_ROLE.message, errorCode: ERROR_MESSAGES.INVALID_ROLE.code };
  }
  // Phone/OTP and Firebase sign-in are both public, unauthenticated entry
  // points (customer + partner apps only) — gobhi/staff accounts must only
  // ever be created via the authenticated POST /admin/staff path. Without
  // this, anyone could verify an OTP for a brand-new phone number with
  // role:'gobhi' and self-provision a staff account.
  if (role === ROLES.GOBHI) {
    throw { status: 403, error: ERROR_MESSAGES.GOBHI_SIGNUP_FORBIDDEN.message, errorCode: ERROR_MESSAGES.GOBHI_SIGNUP_FORBIDDEN.code };
  }
  if (!VALID_TYPES.includes(type)) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_TYPE.message, errorCode: ERROR_MESSAGES.INVALID_TYPE.code };
  }

  let user = await prisma.user.findUnique({ where: { phone } });
  const isNewUser = !user;

  if (!user) {
    // Unlike GOBHI's block above (unconditional — gobhi never legitimately
    // logs in via phone/OTP at all), this only guards NEW-account creation:
    // an existing trainer (created by their employing partner via
    // createTrainerService) must still be able to log in through this same
    // phone/OTP flow — see the "token is always keyed off the account's
    // real DB role" comment below for why the caller-supplied `role` is
    // irrelevant once the row already exists.
    if (role === ROLES.TRAINER) {
      throw { status: 403, error: 'Trainer accounts can only be created by a gym partner.' };
    }
    // Resolve an incoming referral code to the referrer's id — silently
    // ignored if the code doesn't match anyone (typo'd code shouldn't block
    // signup). Self-referral is structurally impossible: this user's own row
    // (and the code derived from it) doesn't exist yet at this point.
    let referredByUserId = null;
    if (referralCode && typeof referralCode === 'string' && referralCode.trim()) {
      const referrer = await prisma.user.findUnique({ where: { referralCode: referralCode.trim().toUpperCase() } });
      if (referrer) referredByUserId = referrer.id;
    }
    // No existence check against gym-service here (a different service's
    // database) — same posture as an unrecognized referralCode: a bad/typo'd
    // gymId shouldn't be able to block signup. Worst case is a stale/invalid
    // linkedGymId that later fails to resolve client-side, not a broken login.
    const resolvedLinkedGymId = Number.isInteger(Number(linkedGymId)) && Number(linkedGymId) > 0
      ? Number(linkedGymId)
      : null;
    try {
      user = await prisma.user.create({
        data: {
          // Phone+OTP signup never collects a name, so this is left null rather
          // than a placeholder like 'User' — each app prompts for it once,
          // after first login, when it sees name is missing.
          name: name || null,
          phone,
          email: email || null,
          role,
          type,
          gobhiType: role === ROLES.GOBHI ? gobhiType : null,
          referredByUserId,
          updatedAt: new Date(),
        },
      });
    } catch (err) {
      // P2002 on the phone-unique constraint means a concurrent verify call
      // for this same brand-new phone (double-tap, or a client retry on a
      // flaky connection) already created the account between our
      // findUnique above and this create. Fall through with the now-
      // existing row and let the referralCode step below no-op to the same
      // value, instead of surfacing a raw 500 for what should be a
      // successful login.
      if (err.code === 'P2002') {
        user = await prisma.user.findUnique({ where: { phone } });
        if (!user) throw err;
      } else {
        throw err;
      }
    }
    // Follow-up update rather than a single create: the code is derived
    // from the id Postgres just assigned, so it can't be known beforehand.
    user = await prisma.user.update({
      where: { id: user.id },
      data: { referralCode: referralCodeFor(user.id) },
    });
    // Route the join-gym pointer through linkGym so the GymLink row (source
    // gym_qr) is written alongside User.linkedGymId, exactly as a self-link or
    // the existing-user backfill below does. Never throws for gym_qr.
    // A join link must name a real, approved partner gym (a crafted id would
    // otherwise put the user on — and bill — any gym id they like).
    if (resolvedLinkedGymId && await isLinkablePartnerGym(resolvedLinkedGymId)) {
      const linked = await requestJoinAtLogin(user.id, resolvedLinkedGymId);
      if (linked) user = linked;
    }
  } else if (!user.isActive) {
    throw { status: 403, error: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.message, errorCode: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.code };
  }

  // Attendance-SaaS wedge: if an existing user logs in via a gym's join link
  // and they don't already have a linkedGymId, backfill it. Only sets when
  // currently null — once set it's immutable (same contract as new-user flow).
  if (user && !user.linkedGymId) {
    const resolvedLinkedGymId = Number.isInteger(Number(linkedGymId)) && Number(linkedGymId) > 0
      ? Number(linkedGymId)
      : null;
    // A join link must name a real, approved partner gym (a crafted id would
    // otherwise put the user on — and bill — any gym id they like).
    if (resolvedLinkedGymId && await isLinkablePartnerGym(resolvedLinkedGymId)) {
      const linked = await requestJoinAtLogin(user.id, resolvedLinkedGymId);
      if (linked) user = linked;
    }
  }

  // Token is always keyed off the account's real DB role/type, never the
  // caller-supplied `role` above — that param only decides what a *new*
  // account gets created as. An existing account authenticates as whatever
  // it already is, regardless of which app/site the login came through
  // (e.g. an existing partner logging in via the customer website).
  const accessToken = generateAccessToken(user.id, user.role, user.type);
  const refreshToken = await issueRefreshFamily(user.id);

  // Activation funnel: signup_completed (new) vs login_completed (returning).
  // distinct_id is the userId so this stitches with the client's pre-login
  // anonymous events once the app calls identify(userId). linked_gym_id
  // (attendance-SaaS wedge) is only ever non-null on a genuine signup_completed
  // — an existing user's linkedGymId can't change on a later login (see the
  // resolvedLinkedGymId comment above), so this measures the /join funnel
  // without a separate event name.
  track(isNewUser ? 'signup_completed' : 'login_completed', user.id, {
    role: user.role,
    user_type: user.type,
    linked_gym_id: user.linkedGymId ?? null,
    ...client,
  });

  // Tell partners, at login, whether their gym already exists so the app can
  // route to the dashboard vs. onboarding without relying on local state. A
  // brand-new user has no gym yet; otherwise ask gym-service.
  let onboarding;
  if (user.role === ROLES.PARTNER) {
    onboarding = isNewUser
      ? { hasGym: false, approved: false, gymId: null, rejectionReason: null, gymCount: 0, hasOtherGyms: false }
      : await fetchPartnerGymSummary(user.id);
  }

  return {
    accessToken,
    refreshToken,
    isNewUser,
    ...(onboarding !== undefined && { onboarding }),
    user: { id: user.id, phone: user.phone, email: user.email, name: user.name, role: user.role, type: user.type, gobhiType: user.gobhiType, linkedGymId: user.linkedGymId, trainerGymId: user.trainerGymId },
  };
}

export async function verifyOtpService({ phone: rawPhone, otp, name, email, role = 'customer', type = 'general', gobhiType, referralCode, linkedGymId }, client = {}) {
  if (!rawPhone) {
    throw { status: 400, error: ERROR_MESSAGES.PHONE_REQUIRED.message, errorCode: ERROR_MESSAGES.PHONE_REQUIRED.code };
  }
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_PHONE.message, errorCode: ERROR_MESSAGES.INVALID_PHONE.code };
  }
  const provider = await loadOtpProvider();
  const skipBypass = provider === 'skip' && otp === SKIP_OTP_CODE && await isSkipAllowlisted(phone);
  if (!skipBypass) {
    const cachedOtp = await redis.get(`otp_code:${phone}`);
    if (!cachedOtp) {
      throw { status: 400, error: ERROR_MESSAGES.OTP_EXPIRED.message, errorCode: ERROR_MESSAGES.OTP_EXPIRED.code };
    }
    
    const attempts = await redis.incr(`otp_attempts:${phone}`);
    if (attempts === 1) {
      // First attempt for this code — start the counter's own clock so it
      // can never outlive the lockout window (see OTP_ATTEMPTS_TTL_SECONDS).
      await redis.expire(`otp_attempts:${phone}`, OTP_ATTEMPTS_TTL_SECONDS);
    }
    if (attempts > OTP_MAX_ATTEMPTS) {
      await redis.del(`otp_code:${phone}`, `otp_attempts:${phone}`);
      throw { status: 400, error: ERROR_MESSAGES.OTP_EXPIRED.message, errorCode: ERROR_MESSAGES.OTP_EXPIRED.code };
    }
    
    if (!safeCompareStrings(cachedOtp, otp)) {
      throw { status: 400, error: ERROR_MESSAGES.INVALID_OTP.message, errorCode: ERROR_MESSAGES.INVALID_OTP.code };
    }
    await redis.del(`otp_code:${phone}`, `otp_attempts:${phone}`);
  }

  return issueSessionForUser({ phone, name, email, role, type, gobhiType, referralCode, linkedGymId }, client);
}

export async function verifyFirebaseTokenService({ idToken, name, email, role = 'customer', type = 'general', gobhiType, referralCode, linkedGymId }, client = {}) {
  if (!idToken) {
    throw { status: 400, error: 'idToken is required', errorCode: 'ID_TOKEN_REQUIRED' };
  }
  const { verifyFirebaseIdToken } = await import('../utils/firebaseAdmin.js');
  let decoded;
  try {
    decoded = await verifyFirebaseIdToken(idToken);
  } catch (err) {
    warnFailure('identity_provider_verification_failed', Object.assign(new Error('Identity provider rejected the token'), { code: err.code }));
    throw { status: 401, error: 'Invalid or expired Firebase token', errorCode: 'INVALID_FIREBASE_TOKEN' };
  }
  if (!decoded.phone_number) {
    throw { status: 400, error: 'Firebase token has no verified phone number', errorCode: 'NO_PHONE_IN_TOKEN' };
  }
  // Firebase returns E.164 (+91XXXXXXXXXX); existing users are keyed on the
  // same canonical bare-10-digit phone the OTP-store path uses — normalize so
  // the same person resolves to the same account regardless of which
  // provider verified them.
  const phone = normalizePhone(decoded.phone_number);
  if (!phone) {
    throw { status: 400, error: 'Firebase token has an invalid phone number', errorCode: 'INVALID_PHONE_IN_TOKEN' };
  }

  return issueSessionForUser({ phone, name, email, role, type, gobhiType, referralCode, linkedGymId }, client);
}

// Staff-only Google sign-in (admin portal). Unlike verifyFirebaseTokenService
// above, this never creates a user — it only authenticates an email that
// already has a gobhi-role account (provisioned via the manual signup path),
// so owning a Google account alone can never grant staff/payout access.
export async function googleSignInService({ idToken }) {
  if (!idToken) {
    throw { status: 400, error: 'idToken is required', errorCode: 'ID_TOKEN_REQUIRED' };
  }
  const { verifyStaffFirebaseIdToken } = await import('../utils/firebaseAdmin.js');
  let decoded;
  try {
    decoded = await verifyStaffFirebaseIdToken(idToken);
  } catch (err) {
    warnFailure('identity_provider_verification_failed', Object.assign(new Error('Identity provider rejected the token'), { code: err.code }));
    throw { status: 401, error: 'Invalid or expired Google sign-in token', errorCode: 'INVALID_FIREBASE_TOKEN' };
  }
  if (!decoded.email || !decoded.email_verified) {
    throw { status: 400, error: 'Google account has no verified email', errorCode: 'NO_EMAIL_IN_TOKEN' };
  }

  const user = await prisma.user.findUnique({ where: { email: decoded.email } });
  if (!user || user.role !== ROLES.GOBHI) {
    throw { status: 403, error: 'No staff account exists for this email', errorCode: 'NO_STAFF_ACCOUNT' };
  }
  if (!user.isActive) {
    throw { status: 403, error: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.message, errorCode: ERROR_MESSAGES.ACCOUNT_DEACTIVATED.code };
  }

  const accessToken = generateAccessToken(user.id, user.role, user.type);
  const refreshToken = await issueRefreshFamily(user.id);
  track('login_completed', user.id, { role: user.role, user_type: user.type, method: 'google' });

  return {
    accessToken,
    refreshToken,
    user: { id: user.id, phone: user.phone, email: user.email, name: user.name, role: user.role, type: user.type, gobhiType: user.gobhiType },
  };
}

// --- Account cohort (staff-assigned segmentation: friends & family, testing...) ---

const COHORT_BULK_MAX = 500;
const COHORT_SELECT = { id: true, name: true, role: true, accountCohort: true };

function assertValidCohort(cohort) {
  if (!VALID_ACCOUNT_COHORTS.includes(cohort)) {
    throw { status: 400, error: `accountCohort must be one of: ${VALID_ACCOUNT_COHORTS.join(', ')}` };
  }
}

export async function setAccountCohortService(targetId, cohort, actorId) {
  assertValidCohort(cohort);
  const id = Number(targetId);
  if (!Number.isInteger(id) || id <= 0) throw { status: 400, error: 'Invalid user id' };
  const before = await prisma.user.findUnique({ where: { id }, select: COHORT_SELECT });
  if (!before) throw { status: 404, error: 'User not found' };
  if (before.accountCohort === cohort) return before;
  const updated = await prisma.user.update({ where: { id }, data: { accountCohort: cohort }, select: COHORT_SELECT });
  track('user_cohort_changed', actorId, { targetUserId: id, from: before.accountCohort, to: cohort });
  return updated;
}

// Beta-cohort building: tag many users in one call. Unknown ids are reported
// back rather than failing the whole batch.
export async function setAccountCohortBulkService(userIds, cohort, actorId) {
  assertValidCohort(cohort);
  if (!Array.isArray(userIds) || userIds.length === 0) throw { status: 400, error: 'userIds must be a non-empty array' };
  if (userIds.length > COHORT_BULK_MAX) throw { status: 400, error: `At most ${COHORT_BULK_MAX} users per request` };
  const ids = [...new Set(userIds.map(Number))];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw { status: 400, error: 'userIds must be positive integers' };
  const found = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true } });
  const foundIds = found.map((u) => u.id);
  const { count } = await prisma.user.updateMany({ where: { id: { in: foundIds } }, data: { accountCohort: cohort } });
  track('user_cohort_bulk_changed', actorId, { to: cohort, updated: count });
  const foundSet = new Set(foundIds);
  return { updated: count, notFound: ids.filter((n) => !foundSet.has(n)) };
}

// Ids of every account NOT at the default cohort, grouped by cohort. Analytics
// (booking-service) filters events by user id with this: the non-default
// cohorts are the small ones, so the id lists stay short even though
// UNKNOWN_USERS is nearly everyone. Ids are strings to match the warehouse's
// distinct_id column.
export async function listNonDefaultCohortIdsService() {
  const rows = await prisma.user.findMany({
    where: { accountCohort: { not: 'UNKNOWN_USERS' } },
    select: { id: true, accountCohort: true },
    orderBy: { id: 'asc' },
  });
  const out = Object.fromEntries(
    VALID_ACCOUNT_COHORTS.filter((c) => c !== 'UNKNOWN_USERS').map((c) => [c, []]),
  );
  for (const r of rows) out[r.accountCohort].push(String(r.id));
  return out;
}

// Staff view of users by cohort, cursor-paginated on id (ascending). Also
// returns per-cohort totals so the admin can see the whole split at a glance.
export async function listUsersByCohortService({ cohort, limit, cursor } = {}) {
  if (cohort !== undefined && cohort !== '') assertValidCohort(cohort);
  const take = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const after = cursor ? Number(cursor) : null;
  if (cursor && (!Number.isInteger(after) || after <= 0)) throw { status: 400, error: 'Invalid cursor' };
  const where = cohort ? { accountCohort: cohort } : {};
  const [rows, grouped] = await Promise.all([
    prisma.user.findMany({
      where: after ? { ...where, id: { gt: after } } : where,
      select: { id: true, name: true, phone: true, email: true, role: true, accountCohort: true, createdAt: true },
      orderBy: { id: 'asc' },
      take: take + 1,
    }),
    prisma.user.groupBy({ by: ['accountCohort'], _count: { _all: true } }),
  ]);
  const hasMore = rows.length > take;
  const users = hasMore ? rows.slice(0, take) : rows;
  const counts = Object.fromEntries(VALID_ACCOUNT_COHORTS.map((c) => [c, 0]));
  for (const g of grouped) counts[g.accountCohort] = g._count._all;
  return { users, counts, nextCursor: hasMore ? users[users.length - 1].id : null };
}

// --- Staff (gobhi) management, driven by the admin portal's own Staff page ---

export async function listStaffService() {
  const staff = await prisma.user.findMany({
    where: { role: ROLES.GOBHI },
    select: { id: true, name: true, email: true, gobhiType: true, isActive: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  return staff;
}

// Reuses signupService's validation/creation, but hardcodes role to gobhi —
// the client can never smuggle in a different role through this endpoint,
// unlike the public /signup route this wraps.
export async function createStaffService({ name, email, password, gobhiType }, actorId) {
  const result = await signupService({ name, email, password, role: ROLES.GOBHI, type: 'general', gobhiType });
  track('staff_account_created', actorId, { newUserId: result.user.id, gobhiType });
  return result;
}

const STAFF_STATUS_MAX_ATTEMPTS = 4;
const STAFF_STATUS_RETRY_BASE_MS = 40;

export async function updateStaffStatusService(targetId, isActive, actorId) {
  const id = Number(targetId);
  if (id === actorId) {
    throw { status: 400, error: 'You cannot change your own access' };
  }
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target || target.role !== ROLES.GOBHI) {
    throw { status: 404, error: 'Staff account not found' };
  }

  for (let attempt = 1; attempt <= STAFF_STATUS_MAX_ATTEMPTS; attempt++) {
    try {
      const updated = await prisma.$transaction(async (tx) => {
        if (!isActive) {
          // Serializable isolation makes the count-check-then-update atomic
          // against a concurrent deactivation of a DIFFERENT staff account:
          // Postgres detects the overlapping read (active-gobhi count) vs.
          // write (a gobhi row's isActive) between two such transactions and
          // aborts one as a serialization failure (P2034) instead of letting
          // both commit and zero out active staff. Same retry-on-P2034
          // pattern as booking-service's reserveBookingSlot.
          const activeCount = await tx.user.count({ where: { role: ROLES.GOBHI, isActive: true } });
          if (activeCount <= 1) {
            throw { status: 400, error: 'Cannot deactivate the last remaining active staff account' };
          }
        }
        return tx.user.update({
          where: { id },
          data: { isActive },
          select: { id: true, name: true, email: true, gobhiType: true, isActive: true, createdAt: true },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

      track(isActive ? 'staff_account_reactivated' : 'staff_account_revoked', actorId, { targetUserId: id });
      return updated;
    } catch (err) {
      if (err && err.status) throw err;
      if (err?.code === 'P2034' && attempt < STAFF_STATUS_MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, STAFF_STATUS_RETRY_BASE_MS * attempt));
        continue;
      }
      throw err;
    }
  }
}

// Partner-only — mirrors createStaffService's "never public self-signup"
// posture (see the ROLES.TRAINER guard in issueSessionForUser above), but
// phone+OTP instead of email+password since a gym trainer is exactly the
// kind of individual who already expects that login pattern from the
// customer/partner apps. assertPartnerOwnsGym is the same ownership check
// booking-service/wallet-service already use for their own gym-scoped
// partner endpoints — duplicated here for the same reason those are
// duplicated per-service (independent microservices, no shared code layer).
export async function createTrainerService({ name, phone: rawPhone }, gymId, partnerId) {
  await assertPartnerOwnsGym(gymId, partnerId);

  const phone = normalizePhone(rawPhone);
  if (!phone) {
    throw { status: 400, error: ERROR_MESSAGES.INVALID_PHONE.message, errorCode: ERROR_MESSAGES.INVALID_PHONE.code };
  }
  const trimmedName = (name || '').trim();
  if (!trimmedName) {
    throw { status: 400, error: 'name is required' };
  }

  const phoneTaken = (existing) => ({
    status: 409,
    error: existing.role === ROLES.TRAINER
      ? 'This phone number is already registered as a trainer.'
      : `This phone number is already registered as a ${existing.role}. A phone number can only be one account.`,
  });

  const existing = await prisma.user.findUnique({ where: { phone } });
  if (existing) throw phoneTaken(existing);

  let trainer;
  try {
    trainer = await prisma.user.create({
      data: {
        name: trimmedName,
        phone,
        role: ROLES.TRAINER,
        type: 'general',
        trainerGymId: gymId,
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    // P2002 on the unique phone: a concurrent request (double-tap, client
    // retry) created this number between the lookup above and this insert.
    // That is the same "already registered" answer, not a server error.
    if (err?.code === 'P2002') {
      const winner = await prisma.user.findUnique({ where: { phone } });
      if (winner) throw phoneTaken(winner);
    }
    throw err;
  }
  track('trainer_account_created', partnerId, { trainerId: trainer.id, gymId });
  return { id: trainer.id, name: trainer.name, phone: trainer.phone, isActive: trainer.isActive, createdAt: trainer.createdAt };
}

export async function listTrainersForGymService(gymId, partnerId) {
  await assertPartnerOwnsGym(gymId, partnerId);
  return prisma.user.findMany({
    where: { role: ROLES.TRAINER, trainerGymId: gymId },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, phone: true, isActive: true, createdAt: true },
  });
}

// No "last active trainer" floor (unlike updateStaffStatusService) — a gym
// can legitimately have zero active trainers, that's just a gym without
// trainers, not a locked-out platform.
export async function updateTrainerStatusService(trainerId, isActive, gymId, partnerId) {
  await assertPartnerOwnsGym(gymId, partnerId);
  const trainer = await prisma.user.findUnique({ where: { id: trainerId } });
  if (!trainer || trainer.role !== ROLES.TRAINER || trainer.trainerGymId !== gymId) {
    throw { status: 404, error: 'Trainer not found at this gym' };
  }
  const updated = await prisma.user.update({
    where: { id: trainerId },
    data: { isActive },
    select: { id: true, name: true, email: true, gobhiType: true, isActive: true, createdAt: true },
  });
  track(
      isActive ? 'trainer_account_reactivated' : 'trainer_account_deactivated',
      partnerId,
      { trainerId, gymId });
  return updated;
}
