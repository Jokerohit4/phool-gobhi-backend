import { createHash } from 'node:crypto';
import prisma from '../db/prisma.js';

// The journeys the website offers. Anything else is refused, so the table only
// ever holds values the app knows how to read.
export const DEFERRED_JOURNEYS = ['weight', 'build-muscle', 'general', 'fatty-liver', 'diabetes'];
export const DEFERRED_PLATFORMS = ['android', 'ios'];
export const DEFERRED_TTL_MS = 48 * 60 * 60 * 1000;

function salt() {
  return process.env.DEFERRED_LINK_SALT || process.env.JWT_SECRET || '';
}

export function hashIp(ip) {
  return createHash('sha256').update(`${salt()}:${ip}`).digest('hex');
}

// A plain IPv4/IPv6 literal, nothing else: the value is hashed, but a stray
// string should not be stored even in that form.
export function cleanIp(value) {
  const ip = String(value ?? '').trim();
  if (!ip || ip.length > 45) return null;
  return /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null;
}

/// Records that someone on [clientIp] chose [journey] and is about to install
/// on [platform]. Silently ignores anything that cannot be matched later.
export async function recordDeferredLink({ journey, platform, clientIp }, db = prisma, now = new Date()) {
  const ip = cleanIp(clientIp);
  if (!DEFERRED_JOURNEYS.includes(journey) || !DEFERRED_PLATFORMS.includes(platform) || !ip) {
    return { recorded: false };
  }
  await db.deferredLink.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - DEFERRED_TTL_MS) } } });
  await db.deferredLink.create({ data: { ipHash: hashIp(ip), platform, journey, createdAt: now } });
  return { recorded: true };
}

/// Pure: which journey the candidates point to. Everyone behind one address
/// (a campus, a shared connection) looks the same, so two different journeys
/// mean we cannot tell whose it is and the answer is none.
export function journeyFromCandidates(candidates) {
  const journeys = new Set(candidates.map((row) => row.journey));
  return journeys.size === 1 ? [...journeys][0] : null;
}

/// The journey for a fresh install on [clientIp] / [platform], once. Marks what
/// it read as claimed whether or not it could decide, so it never matches twice.
export async function claimDeferredLink({ platform, clientIp }, db = prisma, now = new Date()) {
  const ip = cleanIp(clientIp);
  if (!ip || !DEFERRED_PLATFORMS.includes(platform)) return { journey: null };
  const candidates = await db.deferredLink.findMany({
    where: {
      ipHash: hashIp(ip),
      platform,
      claimedAt: null,
      createdAt: { gte: new Date(now.getTime() - DEFERRED_TTL_MS) },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!candidates.length) return { journey: null };
  await db.deferredLink.updateMany({
    where: { id: { in: candidates.map((row) => row.id) } },
    data: { claimedAt: now },
  });
  return { journey: journeyFromCandidates(candidates) };
}
