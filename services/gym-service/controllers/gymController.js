import { recordRequestError } from '../utils/logger.js';
import * as gymService from '../services/gymService.js';
import * as exportService from '../services/exportService.js';
import * as placesService from '../services/placesService.js';
import { generateWindowedSlots } from '../utils/slots.js';
import { track } from '../utils/analytics.js';
import { isSlotInPastOrTooSoon, getDayOfWeek, todayDateStringIST, MIN_LEAD_MINUTES } from '../utils/slotTiming.js';
import { googleIdTokenHeader } from '../utils/googleIdToken.js';
import { DOC_MAX_BYTES, DOC_ALLOWED_FORMATS, isTrustedDocUrl, isPublicIdInGymFolder, signDocUpload, fetchUploadedDoc, discardUploadedDoc } from '../utils/docUpload.js';
import { hasCloudinary, uploadBufferToCloudinary, signCloudinaryUpload, withGymImageTransform } from '../utils/upload.js';
import { sanitizeApiResponse } from '../utils/normalizeDecimal.js';
import { toPublicGym, toPublicGyms } from '../utils/publicGym.js';

const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://booking-service:5005';

export const listGyms = async (req, res) => {
  try {
    const { city, minPrice, maxPrice, search, amenities, sort } = req.query;
    // Optional pagination (?limit=&offset=); ignored when not a positive/non-negative integer.
    const limit = /^\d+$/.test(String(req.query.limit ?? '')) ? parseInt(req.query.limit, 10) : undefined;
    const offset = /^\d+$/.test(String(req.query.offset ?? '')) ? parseInt(req.query.offset, 10) : undefined;
    const userLat = parseFloat(req.headers['x-user-lat']);
    const userLng = parseFloat(req.headers['x-user-lng']);
    const gyms = await gymService.listGyms({
      city,
      minPrice: minPrice ? parseFloat(minPrice) : undefined,
      maxPrice: maxPrice ? parseFloat(maxPrice) : undefined,
      search,
      amenities,
      sort,
      limit,
      offset,
      userLat: isNaN(userLat) ? null : userLat,
      userLng: isNaN(userLng) ? null : userLng,
    });
    // Public route: identity is not available here, so everyone gets the
    // public view (see utils/publicGym.js).
    res.json({ data: sanitizeApiResponse(toPublicGyms(gyms)) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listGymsAdmin = async (req, res) => {
  try {
    const { status, partnerId } = req.query;
    const gyms = await gymService.listGymsAdmin({ status, partnerId });
    res.json({ data: sanitizeApiResponse(gyms) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Admin (gobhi) single-gym lookup — unlike getGym above, this doesn't 404
// on a pending/rejected gym, so staff can open the detail view before approving.
export const getGymAdmin = async (req, res) => {
  try {
    const gym = await gymService.getGymByIdRaw(parseInt(req.params.id));
    res.json({ data: sanitizeApiResponse(gym) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGym = async (req, res) => {
  try {
    const userLat = parseFloat(req.headers['x-user-lat']);
    const userLng = parseFloat(req.headers['x-user-lng']);
    const gym = await gymService.getGymById(
      parseInt(req.params.id),
      isNaN(userLat) ? null : userLat,
      isNaN(userLng) ? null : userLng
    );
    res.json({ data: sanitizeApiResponse(toPublicGym(gym)) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Public: true nearest-gym distance for a lat/lng, ignoring the 40km
// discovery cutoff listGyms applies — backs the website's location_resolved
// analytics event (fired for every visitor, whether or not they'd see any
// gym in the regular list) rather than any customer-facing feature.
export const getNearestGymDistance = async (req, res) => {
  try {
    const userLat = parseFloat(req.headers['x-user-lat']);
    const userLng = parseFloat(req.headers['x-user-lng']);
    if (isNaN(userLat) || isNaN(userLng)) {
      return res.status(400).json({ error: 'x-user-lat/x-user-lng headers are required' });
    }
    const result = await gymService.getNearestGymDistance(userLat, userLng);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymInternal = async (req, res) => {
  try {
    const { startTime, date } = req.query;
    const gym = await gymService.getGymInternalWithSlotPrice(parseInt(req.params.id), startTime, date);
    res.json({ data: sanitizeApiResponse(gym) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// [includeUnbookable] keeps slots that exist and have capacity but start
// inside the MIN_LEAD_MS booking window, returning them flagged
// `bookable: false` instead of dropping them.
//
// Why opt-in rather than always-on: silently deleting them is a real UX bug
// (at 18:20 the 19:00 slot just vanishes, and if every remaining slot today is
// inside the window the whole date chip disappears — which reads as "this gym
// is full", not "you're too late to pre-book"). But this same helper backs
// getGymAvailability, and the website/partner slot grids treat every returned
// slot as tappable. So the default stays byte-identical for existing callers,
// and a client opts in only once it actually renders the disabled state.
//
// Safe to expose: booking creation independently re-checks the lead time
// (booking-service bookingService.js, isSlotInPastOrTooSoon), so a client that
// ignores the flag and posts anyway is still rejected server-side.
// Upper bound on the booking-service slot-count lookup. It is best-effort
// (counts default to empty), so a slow booking-service should degrade to
// "all slots open" rather than stall the slot list.
const SLOT_COUNTS_TIMEOUT_MS = 3000;
// How many per-day slot-count calls the availability endpoint keeps in flight
// when it has to fall back to the per-day route.
const SLOT_COUNTS_FALLBACK_CONCURRENCY = 5;

async function bookingInternalHeaders() {
  return {
    'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
    ...(await googleIdTokenHeader(BOOKING_SERVICE_URL)),
  };
}

// Best-effort booked counts for one date: { [startTime]: n }. Never throws.
async function fetchSlotCounts(gymId, date) {
  try {
    const resp = await fetch(
      `${BOOKING_SERVICE_URL}/internal/slot-counts/${gymId}?date=${encodeURIComponent(date)}`,
      { headers: await bookingInternalHeaders(), signal: AbortSignal.timeout(SLOT_COUNTS_TIMEOUT_MS) }
    );
    if (resp.ok) {
      const body = await resp.json();
      return body.data || {};
    }
  } catch (_) {
    // booking-service down — leave counts empty so slots still render
  }
  return {};
}

// Best-effort booked counts for a date range in one call:
// { [date]: { [startTime]: n } }. Returns null (not {}) when the batch route
// does not exist yet (404: gym-service deployed ahead of booking-service) so
// the caller can fall back to per-day calls. Any other failure resolves to {}
// — the same "treat everything as open" posture as the per-day lookup.
async function fetchSlotCountsRange(gymId, from, to) {
  try {
    const resp = await fetch(
      `${BOOKING_SERVICE_URL}/internal/slot-counts/${gymId}/range?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { headers: await bookingInternalHeaders(), signal: AbortSignal.timeout(SLOT_COUNTS_TIMEOUT_MS) }
    );
    if (resp.status === 404) return null;
    if (resp.ok) {
      const body = await resp.json();
      return body.data || {};
    }
  } catch (_) {
    // booking-service down
  }
  return {};
}

// Runs fn over items with at most `limit` in flight; results keep input order.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Pure assembly of one day's annotated slots from already-fetched inputs.
function annotateSlots({ gym, hours, priceMap, blockedTimes, counts, date, includeUnbookable }) {
  let slots = generateWindowedSlots(hours, gym.slotDuration);

  // Attach each slot's per-time-of-day price (same value every date),
  // falling back to the gym's flat sessionPrice where no explicit row exists.
  slots = slots.map(s => ({ ...s, price: priceMap.has(s.startTime) ? priceMap.get(s.startTime) : gym.sessionPrice }));

  // Filter out blocked slots for the requested date
  if (date) {
    slots = slots.filter(s => !blockedTimes.has(s.startTime));
  }

  return slots
    .map(s => {
      const booked = counts[s.startTime] || 0;
      const available = Math.max(gym.capacity - booked, 0);
      const bookable = !date || !isSlotInPastOrTooSoon(date, s.startTime);
      return {
        ...s,
        booked,
        available,
        bookable,
        ...(bookable ? {} : { unbookableReason: 'LEAD_TIME' }),
      };
    })
    // A full slot is genuinely gone — nothing the customer can do about it, so
    // it stays filtered in both modes. Lead-time slots are different: they are
    // bookable information ("too late for this one"), which is why only they
    // survive when includeUnbookable is set.
    .filter(s => s.available > 0)
    .filter(s => includeUnbookable || s.bookable);
}

async function getAnnotatedSlotsForDate(gym, gymId, date, { includeUnbookable = false } = {}) {
  // A date-less call (no known caller today, but preserved for safety) has
  // no day-of-week to resolve hours against — default to today's IST
  // calendar day rather than guessing.
  const dayOfWeek = getDayOfWeek(date || todayDateStringIST());
  // Hours, prices, blocks and booked counts are independent reads — one
  // round of latency instead of four. Best-effort counts annotate each slot
  // with real availability; if booking-service is unreachable, fall back to
  // assuming all slots are open.
  const [hours, priceMap, blocks, counts] = await Promise.all([
    gymService.getOperatingHours(gymId, dayOfWeek),
    gymService.getSlotPriceMap(gymId),
    date ? gymService.getSlotBlocks(gymId, date) : Promise.resolve([]),
    date ? fetchSlotCounts(gymId, date) : Promise.resolve({}),
  ]);
  return annotateSlots({
    gym, hours, priceMap, counts, date, includeUnbookable,
    blockedTimes: new Set(blocks.map(b => b.startTime)),
  });
}

export const getGymSlots = async (req, res) => {
  try {
    const gymId = parseInt(req.params.id);
    const { date } = req.query;
    const includeUnbookable = req.query.includeUnbookable === 'true';

    // Narrow read — only the fields slot generation uses (no images/reviews).
    const gym = await gymService.getGymForSlots(gymId);
    const annotated = await getAnnotatedSlotsForDate(gym, gymId, date, { includeUnbookable });

    // leadTimeMinutes is echoed so a client can word its own "book at least N
    // minutes ahead" copy from the server's rule instead of hardcoding 60 and
    // silently drifting if the rule ever changes.
    res.json({
      data: sanitizeApiResponse({
        slots: annotated,
        capacity: gym.capacity,
        leadTimeMinutes: MIN_LEAD_MINUTES,
      }),
    });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Which of the next `days` dates have at least one bookable slot — lets the
// app grey out/hide date picker entries without re-deriving availability
// client-side from a full slot fetch per day.
export const getGymAvailability = async (req, res) => {
  try {
    const gymId = parseInt(req.params.id);
    const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 30);

    const gym = await gymService.getGymForSlots(gymId);

    // Anchor on the IST calendar day (not the server's UTC date) so this
    // stays aligned with isSlotInPastOrTooSoon's IST-based comparison —
    // otherwise the day list would be off by one for ~5.5 hours a day.
    const IST_OFFSET_MS = (5 * 60 + 30) * 60000;
    const istNow = new Date(Date.now() + IST_OFFSET_MS);
    const anchor = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate());
    const dates = Array.from({ length: days }, (_, i) =>
      new Date(anchor + i * 86400000).toISOString().split('T')[0]
    );
    const from = dates[0];
    const to = dates[dates.length - 1];

    // Everything that does not vary per day is read once: the price map, all
    // 7 weekdays' hours (one query), every block in the range (one query) and
    // — preferably — every day's booked counts (one booking-service call).
    const [hoursRows, priceMap, blockRows, rangeCounts] = await Promise.all([
      gymService.getOperatingHoursAllDays(gymId),
      gymService.getSlotPriceMap(gymId),
      gymService.getSlotBlocksInRange(gymId, from, to),
      fetchSlotCountsRange(gymId, from, to),
    ]);
    const hoursByDay = new Map(hoursRows.map(r => [r.dayOfWeek, r]));
    const blockedByDate = new Map();
    for (const b of blockRows) {
      if (!blockedByDate.has(b.date)) blockedByDate.set(b.date, new Set());
      blockedByDate.get(b.date).add(b.startTime);
    }

    // Older booking-service without the batch route: per-day calls, capped.
    let countsByDate = rangeCounts;
    if (countsByDate === null) {
      const perDay = await mapWithConcurrency(dates, SLOT_COUNTS_FALLBACK_CONCURRENCY, d => fetchSlotCounts(gymId, d));
      countsByDate = Object.fromEntries(dates.map((d, i) => [d, perDay[i]]));
    }

    const results = dates.map(date => {
      // One pass including lead-time-blocked slots, so both facts come from
      // the same data: `available` keeps its original meaning (something can
      // actually be booked), while `hasSlots` says the gym is open then but
      // every remaining slot is inside the booking lead.
      //
      // Without the second flag a client can't tell "this gym is shut today"
      // from "you're too late to pre-book today", and the date chip vanishes
      // either way — which is exactly what made the lead-time rule read as a
      // bug rather than a rule.
      const slots = annotateSlots({
        gym,
        hours: hoursByDay.get(getDayOfWeek(date)) ?? null,
        priceMap,
        blockedTimes: blockedByDate.get(date) ?? new Set(),
        counts: countsByDate[date] || {},
        date,
        includeUnbookable: true,
      });
      return {
        date,
        available: slots.some(s => s.bookable),
        hasSlots: slots.length > 0,
      };
    });

    res.json({ data: sanitizeApiResponse({ dates: results }) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getPartnerGyms = async (req, res) => {
  try {
    const gyms = await gymService.getPartnerGyms(req.userId);
    res.json({ data: sanitizeApiResponse(gyms) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal: onboarding summary for a partner (auth-service calls this at login).
export const getPartnerGymSummaryInternal = async (req, res) => {
  try {
    const summary = await gymService.getPartnerGymSummary(parseInt(req.params.partnerId));
    res.json({ data: summary });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createGym = async (req, res) => {
  try {
    const gym = await gymService.createGym(req.userId, req.body);
    // Supply funnel: a gym is created already submitted for approval (isApproved=false).
    track('gym_created', req.userId, {
      gym_id: gym.id, city: gym.city, session_price: gym.sessionPrice,
    });
    res.status(201).json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateGym = async (req, res) => {
  try {
    const gym = await gymService.updateGym(parseInt(req.params.id), req.userId, req.body);
    res.json({ data: sanitizeApiResponse(gym) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const refreshGoogleRating = async (req, res) => {
  try {
    const gym = await gymService.refreshGoogleRating(parseInt(req.params.id), req.userId);
    res.json({ data: sanitizeApiResponse(gym) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteGym = async (req, res) => {
  try {
    const gym = await gymService.softDeleteGym(parseInt(req.params.id), req.userId);
    res.json({ data: sanitizeApiResponse(gym) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Admin (gobhi) soft-delete/restore. Body: {isActive: boolean}.
export const setGymActiveAdmin = async (req, res) => {
  try {
    const { isActive } = req.body;
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive (boolean) is required' });
    }
    const gym = await gymService.setGymActiveAdmin(parseInt(req.params.id), isActive);
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Admin (gobhi) hard delete. Refuses (409) if the gym has any booking
// history — even cancelled — since deleting it would leave those bookings'
// gymId dangling with nothing for the admin/partner UI to render; the
// booking-service check fails closed (blocks delete) if unreachable, since
// this action is irreversible. Use setGymActiveAdmin instead in that case.
export const deleteGymAdmin = async (req, res) => {
  try {
    const gymId = parseInt(req.params.id);

    let bookingCount;
    try {
      const resp = await fetch(`${BOOKING_SERVICE_URL}/internal/gym/${gymId}/booking-count`, {
        headers: {
          'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
          ...(await googleIdTokenHeader(BOOKING_SERVICE_URL)),
        },
      });
      if (!resp.ok) throw new Error('booking-service returned an error');
      const body = await resp.json();
      bookingCount = body.data?.count ?? 0;
    } catch (_) {
      return res.status(503).json({ error: 'Could not verify booking history for this gym — try again' });
    }

    if (bookingCount > 0) {
      return res.status(409).json({
        error: `This gym has ${bookingCount} booking${bookingCount === 1 ? '' : 's'} on record — deactivate it instead of deleting.`,
      });
    }

    await gymService.deleteGymAdmin(gymId);
    res.json({ data: { message: 'Gym deleted' } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Signature for a browser-direct Cloudinary upload — see utils/upload.js's
// signCloudinaryUpload comment for why this exists instead of always
// uploading through this service.
export const getUploadSignature = (req, res) => {
  const type = req.query.type === 'doc' ? 'doc' : 'image';
  if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
  res.json({
    data: signCloudinaryUpload({
      folder: type === 'doc' ? 'phool-gobhi/docs' : 'phool-gobhi/gyms',
      // 'auto' either way — gym media can now be a photo or a video, and
      // 'auto' correctly classifies whichever one the partner picked
      // instead of forcing every upload down the image-only pipeline.
      resourceType: 'auto',
    }),
  });
};

export const addGymImage = async (req, res) => {
  try {
    let imageUrl, publicId, mediaType;
    if (req.file) {
      // Legacy multipart path (Flutter apps) — images only, see the
      // GymImage.mediaType schema comment for why video never comes
      // through here.
      if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
      const result = await uploadBufferToCloudinary(req.file.buffer, {
        folder: 'phool-gobhi/gyms',
        allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
        transformation: [{ width: 1200, height: 800, crop: 'limit', quality: 'auto' }],
      });
      imageUrl = result.secure_url;
      publicId = result.public_id;
      mediaType = 'image';
    } else if (req.body?.url) {
      // Already uploaded straight to Cloudinary from the browser using a
      // signature from getUploadSignature above — just persist the result.
      // The resize/crop transform only makes sense for a photo; a video's
      // secure_url is stored as-is and sized by the player instead.
      mediaType = req.body.mediaType === 'video' ? 'video' : 'image';
      imageUrl = mediaType === 'video' ? req.body.url : withGymImageTransform(req.body.url);
      publicId = req.body.publicId;
    } else {
      return res.status(400).json({ error: 'No image provided' });
    }
    const image = await gymService.addGymImage(
      parseInt(req.params.id),
      req.userId,
      imageUrl,
      publicId,
      mediaType
    );
    res.status(201).json({ data: image });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Legacy generic upload used by the Flutter partner app's multi-photo
// onboarding flow (POST /api/gyms/upload) — same folder/format/transform as
// addGymImage above, just not tied to a specific gym yet at upload time.
export const uploadGenericImage = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
    const result = await uploadBufferToCloudinary(req.file.buffer, {
      folder: 'phool-gobhi/gyms',
      allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
      transformation: [{ width: 1200, height: 800, crop: 'limit', quality: 'auto' }],
    });
    res.json({ url: result.secure_url });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteGymImage = async (req, res) => {
  try {
    const result = await gymService.deleteGymImage(
      parseInt(req.params.id),
      parseInt(req.params.imageId),
      req.userId
    );
    // Always wrapped in {data: ...} — every other mutation response is, and
    // callers branch on `body.data.pending` to tell a gated request apart
    // from an applied one.
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const addGymDoc = async (req, res) => {
  try {
    let docUrl;
    if (req.file) {
      if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
      const result = await uploadBufferToCloudinary(req.file.buffer, {
        folder: 'phool-gobhi/docs',
        resource_type: 'auto',
        allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'pdf'],
      });
      docUrl = result.secure_url;
    } else if (req.body?.url) {
      // Legacy JSON variant: the client claims the file is already on
      // Cloudinary. Never persist an arbitrary URL (admins open it as a
      // link) - it must be an asset on our own cloud. The multipart branch
      // above and POST /:id/docs/register (which reads the URL back from
      // Cloudinary) are unaffected.
      if (!isTrustedDocUrl(req.body.url)) {
        return res.status(400).json({ error: 'Document url must be a Cloudinary asset of this platform' });
      }
      docUrl = req.body.url;
    } else {
      return res.status(400).json({ error: 'No document provided' });
    }
    const result = await gymService.addGymDoc(
      parseInt(req.params.id),
      req.userId,
      docUrl
    );
    // gymService.addGymDoc returns either the updated brandDocs array
    // (applied) or {pending, editRequest} (gated) — only nest it under
    // `brandDocs` in the former case, otherwise callers can't see `pending`.
    if (result?.pending) {
      return res.status(201).json({ data: result });
    }
    res.status(201).json({ data: { url: docUrl, brandDocs: result } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

function parseGymId(raw) {
  return /^[0-9]{1,10}$/.test(String(raw)) ? Number(raw) : null;
}

// Signed params for a browser-direct document upload, scoped to a gym the
// caller owns. Counterpart of the multipart addGymDoc; see utils/docUpload.js.
export const getDocUploadSignature = async (req, res) => {
  try {
    const gymId = parseGymId(req.params.id);
    if (!gymId) return res.status(400).json({ error: 'Invalid gym id' });
    if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
    await gymService.assertGymOwnedBy(gymId, req.userId);
    res.json({ data: signDocUpload(gymId) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Body: {publicId, resourceType?} (+ optional client hints docType/bytes/format,
// which are ignored: size, format and URL are read back from Cloudinary).
export const registerGymDoc = async (req, res) => {
  try {
    const gymId = parseGymId(req.params.id);
    if (!gymId) return res.status(400).json({ error: 'Invalid gym id' });
    if (!hasCloudinary) return res.status(500).json({ error: 'Image storage is not configured' });
    await gymService.assertGymOwnedBy(gymId, req.userId);

    const { publicId, resourceType } = req.body || {};
    if (!isPublicIdInGymFolder(publicId, gymId)) {
      return res.status(400).json({ error: 'Document does not belong to this gym' });
    }
    if (resourceType !== undefined && resourceType !== 'image') {
      return res.status(400).json({ error: 'Unsupported document resource type' });
    }

    let asset;
    try {
      asset = await fetchUploadedDoc(publicId);
    } catch (err) {
      recordRequestError(err);
      const notFound = err?.http_code === 404 || err?.error?.http_code === 404;
      return res.status(notFound ? 400 : 502).json({
        error: notFound ? 'Uploaded document not found' : 'Could not verify the uploaded document',
      });
    }
    if (asset?.type !== 'upload' || asset?.public_id !== publicId || typeof asset?.secure_url !== 'string') {
      return res.status(400).json({ error: 'Uploaded document not found' });
    }
    if (!DOC_ALLOWED_FORMATS.includes(String(asset.format || '').toLowerCase())) {
      await discardUploadedDoc(publicId);
      return res.status(400).json({ error: 'Invalid file type. Only PDF and images (JPG, PNG, WebP) are allowed.' });
    }
    if (!(asset.bytes > 0) || asset.bytes > DOC_MAX_BYTES) {
      await discardUploadedDoc(publicId);
      return res.status(413).json({ error: 'Document is larger than 10 MB' });
    }

    const result = await gymService.registerGymDoc(gymId, req.userId, asset.secure_url);
    const status = result.alreadyRegistered ? 200 : 201;
    if (result.pending) return res.status(status).json({ data: result });
    res.status(status).json({
      data: { url: asset.secure_url, brandDocs: result.brandDocs, alreadyRegistered: result.alreadyRegistered === true },
    });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteGymDoc = async (req, res) => {
  try {
    const url = req.body?.url || req.query?.url;
    if (!url) {
      return res.status(400).json({ error: 'Document url is required' });
    }
    const result = await gymService.deleteGymDoc(
      parseInt(req.params.id),
      req.userId,
      url
    );
    if (result?.pending) {
      return res.json({ data: result });
    }
    res.json({ data: { brandDocs: result } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Optional per-category scores a review may include, alongside the required
// overall `rating` — a customer can rate any subset of these (see
// gymService.CATEGORY_FIELDS / recomputeGymRating).
const CATEGORY_FIELDS = [
  'equipmentRating',
  'cleanlinessRating',
  'trainerRating',
  'valueForMoneyRating',
  'staffBehaviourRating',
  'crowdRating',
];

export const addReview = async (req, res) => {
  try {
    const { rating, comment } = req.body;
    const r = Number(rating);
    if (!rating || r < 1 || r > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    }

    const categories = {};
    for (const field of CATEGORY_FIELDS) {
      if (req.body[field] == null) continue;
      const value = Number(req.body[field]);
      if (isNaN(value) || value < 1 || value > 5) {
        return res.status(400).json({ error: `${field} must be between 1 and 5` });
      }
      categories[field] = value;
    }

    const review = await gymService.addReview(
      parseInt(req.params.id),
      req.userId,
      rating,
      comment,
      categories
    );
    res.status(201).json({ data: review });
  } catch (err) {
    recordRequestError(err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'You have already reviewed this gym' });
    }
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getGymReviews = async (req, res) => {
  try {
    const reviews = await gymService.getGymReviews(parseInt(req.params.id));
    res.json({ data: sanitizeApiResponse(reviews) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteReview = async (req, res) => {
  try {
    await gymService.deleteReview(parseInt(req.params.id), parseInt(req.params.reviewId));
    res.json({ data: { success: true } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const approveGym = async (req, res) => {
  try {
    const { approved, reason } = req.body || {};
    const gym = await gymService.approveGym(parseInt(req.params.id), {
      approved: approved !== false,
      reason,
    });
    // Supply funnel: gobhi approved/rejected the gym; keyed to the owning partner.
    track(gym.isApproved ? 'gym_approved' : 'gym_rejected', gym.partnerId, { gym_id: gym.id, city: gym.city });
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateGymCommission = async (req, res) => {
  try {
    const gym = await gymService.updateGymCommission(parseInt(req.params.id), Number(req.body?.commissionPct));
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateGymSubscriptionCommission = async (req, res) => {
  try {
    const raw = req.body?.subscriptionCommissionPct;
    const value = raw === null || raw === undefined ? null : Number(raw);
    const gym = await gymService.updateGymSubscriptionCommission(parseInt(req.params.id), value);
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateGymSubscriptionPricingMode = async (req, res) => {
  try {
    const { subscriptionPricingMode, subscriptionFlatFeePerUser } = req.body ?? {};
    const flatFee = subscriptionFlatFeePerUser === null || subscriptionFlatFeePerUser === undefined
      ? null : Number(subscriptionFlatFeePerUser);
    const gym = await gymService.updateGymSubscriptionPricingMode(parseInt(req.params.id), subscriptionPricingMode, flatFee);
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const setGymAttendanceSaasOptedOut = async (req, res) => {
  try {
    const { attendanceSaasOptedOut } = req.body ?? {};
    const gym = await gymService.setAttendanceSaasOptedOut(parseInt(req.params.id), attendanceSaasOptedOut);
    res.json({ data: gym });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getPartnerEditRequests = async (req, res) => {
  try {
    const requests = await gymService.getPartnerEditRequests(parseInt(req.params.id), req.userId);
    res.json({ data: requests });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const listEditRequestsAdmin = async (req, res) => {
  try {
    const requests = await gymService.listEditRequestsAdmin({ status: req.query.status });
    res.json({ data: requests });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getEditRequestAdmin = async (req, res) => {
  try {
    const request = await gymService.getEditRequestAdmin(parseInt(req.params.id));
    res.json({ data: request });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const approveEditRequest = async (req, res) => {
  try {
    const request = await gymService.approveEditRequest(parseInt(req.params.id), req.userId);
    res.json({ data: request });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const rejectEditRequest = async (req, res) => {
  try {
    const request = await gymService.rejectEditRequest(parseInt(req.params.id), req.userId, req.body?.reason);
    res.json({ data: request });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Partner-facing: cancel their own still-pending edit request.
export const withdrawEditRequest = async (req, res) => {
  try {
    const request = await gymService.withdrawEditRequest(parseInt(req.params.id), req.userId);
    res.json({ data: request });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getSlotPrices = async (req, res) => {
  try {
    const slots = await gymService.getSlotPrices(parseInt(req.params.id));
    res.json({ data: slots });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateSlotPrices = async (req, res) => {
  try {
    const slots = await gymService.upsertSlotPrices(parseInt(req.params.id), req.userId, req.body?.prices);
    res.json({ data: slots });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getSubscriptionPlans = async (req, res) => {
  try {
    const plans = await gymService.getSubscriptionPlans(parseInt(req.params.id));
    res.json({ data: plans });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal service-to-service read of a gym's blocks (booking-service's
// createBooking). Same data as getSlotBlocks, guarded by requireInternal
// instead of the partner role.
export const getSlotBlocksInternal = async (req, res) => {
  try {
    const { date } = req.query;
    const blocks = await gymService.getSlotBlocks(parseInt(req.params.gymId), date);
    res.json({ data: blocks });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message });
  }
};

export const getSlotBlocks = async (req, res) => {
  try {
    const { date } = req.query;
    const blocks = await gymService.getSlotBlocks(parseInt(req.params.id), date);
    res.json({ data: blocks });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message });
  }
};

export const createSlotBlock = async (req, res) => {
  try {
    const block = await gymService.createSlotBlock(
      parseInt(req.params.id),
      req.userId,
      req.body
    );
    res.status(201).json({ data: block });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message });
  }
};

export const deleteSlotBlock = async (req, res) => {
  try {
    const result = await gymService.deleteSlotBlock(
      parseInt(req.params.blockId),
      req.userId
    );
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message });
  }
};

// Per-day-of-week operating hours (public read, partner-editable) ----------

export const getOperatingHours = async (req, res) => {
  try {
    const hours = await gymService.getAllOperatingHours(parseInt(req.params.id));
    res.json({ data: hours });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Body: { days: [{dayOfWeek, morningStart, morningEnd, eveningStart, eveningEnd}, ...] } — all 7 days.
export const updateOperatingHours = async (req, res) => {
  try {
    const result = await gymService.upsertOperatingHours(parseInt(req.params.id), req.userId, req.body?.days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Recurring bookable classes (public read, partner CRUD) --------------------

export const getClasses = async (req, res) => {
  try {
    const classes = await gymService.getGymClasses(parseInt(req.params.id));
    res.json({ data: classes });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Upcoming bookable dates for a recurring class, with remaining capacity —
// mirrors getGymAvailability's rolling-window pattern but scoped to one
// class's dayOfWeek instead of every day.
export const getClassOccurrences = async (req, res) => {
  try {
    const gymId = parseInt(req.params.id);
    const classId = parseInt(req.params.classId);
    const days = Math.min(Math.max(parseInt(req.query.days) || 14, 1), 60);

    const cls = await gymService.getClassForOccurrences(gymId, classId);
    const cancelledDates = new Set(cls.cancelledDates);

    // Same IST-anchoring convention as getGymAvailability below.
    const IST_OFFSET_MS = (5 * 60 + 30) * 60000;
    const istNow = new Date(Date.now() + IST_OFFSET_MS);
    const anchor = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate());

    // Same opt-in as GET /:id/slots — see getAnnotatedSlotsForDate. Dropping a
    // lead-time-blocked occurrence is worse here than for a slot: because this
    // loop fills up to `days` entries, removing today's silently promotes NEXT
    // WEEK's date into its place, so a 7pm class at 6:20pm doesn't just vanish
    // — the list confidently shows the same class seven days later with no
    // indication that today's was skipped.
    const includeUnbookable = req.query.includeUnbookable === 'true';
    const dates = [];
    for (let i = 0; dates.length < days && i < days * 7 + 7; i++) {
      const d = new Date(anchor + i * 86400000);
      if (d.getUTCDay() !== cls.dayOfWeek) continue;
      const dateStr = d.toISOString().split('T')[0];
      if (cancelledDates.has(dateStr)) continue;
      const bookable = !isSlotInPastOrTooSoon(dateStr, cls.startTime);
      if (!bookable && !includeUnbookable) continue;
      dates.push({ date: dateStr, bookable });
    }

    let counts = {};
    if (dates.length) {
      try {
        const resp = await fetch(
          `${BOOKING_SERVICE_URL}/internal/class-counts/${classId}?dates=${encodeURIComponent(dates.map(d => d.date).join(','))}`,
          {
            headers: {
              'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
              ...(await googleIdTokenHeader(BOOKING_SERVICE_URL)),
            },
          }
        );
        if (resp.ok) {
          const body = await resp.json();
          counts = body.data || {};
        }
      } catch (_) {
        // booking-service down — leave counts empty so occurrences still render
      }
    }

    const occurrences = dates.map(({ date, bookable }) => ({
      date,
      startTime: cls.startTime,
      endTime: cls.endTime,
      booked: counts[date] || 0,
      available: Math.max(cls.capacity - (counts[date] || 0), 0),
      bookable,
      ...(bookable ? {} : { unbookableReason: 'LEAD_TIME' }),
    }));

    res.json({ data: occurrences, leadTimeMinutes: MIN_LEAD_MINUTES });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createClass = async (req, res) => {
  try {
    const result = await gymService.createClass(parseInt(req.params.id), req.userId, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Body is either an ordinary field edit (name/description/instructor/
// dayOfWeek/startTime/endTime/capacity/price/isActive) or a one-off
// occurrence action: { action: 'cancel_occurrence' | 'uncancel_occurrence', date }.
export const updateClass = async (req, res) => {
  try {
    const result = await gymService.updateClass(parseInt(req.params.id), parseInt(req.params.classId), req.userId, req.body);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteClass = async (req, res) => {
  try {
    const result = await gymService.deleteClass(parseInt(req.params.id), parseInt(req.params.classId), req.userId);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal: booking-service resolves a class by id before booking it.
export const getClassInternal = async (req, res) => {
  try {
    const cls = await gymService.getClassInternal(parseInt(req.params.classId));
    res.json({ data: cls });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Server-side Places proxy — the Google Maps API key never reaches any
// client (web or mobile); callers only ever see this endpoint.
export const placesAutocomplete = async (req, res) => {
  try {
    const { input, sessiontoken, lat, lng } = req.query;
    if (!input || !String(input).trim()) {
      return res.status(400).json({ error: 'input is required' });
    }
    const location = lat && lng ? { lat: Number(lat), lng: Number(lng) } : null;
    const predictions = await placesService.autocomplete(String(input), sessiontoken, location);
    res.json({ data: predictions });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// GET /places/gyms?q=&lat=&lng= — gyms only, nearest first. `q` empty means
// "gyms near me" (needs lat/lng). Separate from placesAutocomplete on purpose:
// that one predicts addresses and must keep doing so for address entry.
export const placesGymSearch = async (req, res) => {
  try {
    const { q, lat, lng } = req.query;
    const query = typeof q === 'string' ? q.trim() : '';
    if (query.length > 80) return res.status(400).json({ error: 'q is too long' });
    const latN = Number(lat);
    const lngN = Number(lng);
    const location =
      lat !== undefined && lng !== undefined && Number.isFinite(latN) && Number.isFinite(lngN)
        ? { lat: latN, lng: lngN }
        : null;
    const results = await placesService.searchGyms({ query, location });
    res.json({ data: results });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const placesDetails = async (req, res) => {
  try {
    const { placeId, sessiontoken } = req.query;
    if (!placeId) {
      return res.status(400).json({ error: 'placeId is required' });
    }
    const details = await placesService.placeDetails(String(placeId), sessiontoken);
    res.json({ data: details });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const placesCity = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json({ data: await placesService.cityFromCoordinates(req.body?.lat, req.body?.lng) });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 502).json({ error: err.error || 'Could not resolve your city. Please choose where you want support.' });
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

// ---- Leads (attendance-SaaS sales pipeline, partner-owned) ----------------
export const listLeads = async (req, res) => {
  try {
    const gymId = parseInt(req.query.gymId);
    if (!Number.isInteger(gymId)) {
      return res.status(400).json({ error: 'gymId query param is required' });
    }
    const leads = await gymService.listLeads(gymId, req.userId, {
      status: req.query.status,
    });
    res.json({ data: leads });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createLead = async (req, res) => {
  try {
    const gymId = parseInt(req.body.gymId);
    if (!Number.isInteger(gymId)) {
      return res.status(400).json({ error: 'gymId is required' });
    }
    const lead = await gymService.createLead(gymId, req.userId, req.body);
    res.status(201).json({ data: lead });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const updateLead = async (req, res) => {
  try {
    const lead = await gymService.updateLead(parseInt(req.params.id), req.userId, req.body);
    res.json({ data: lead });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const deleteLead = async (req, res) => {
  try {
    const deleted = await gymService.deleteLead(parseInt(req.params.id), req.userId);
    res.json({ data: deleted });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};
