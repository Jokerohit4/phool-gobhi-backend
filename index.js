import { createErrorHandler, installProcessErrorLogging, recordProxyError, recordProxyResponse, requestLogging, setProxyTarget, warnFailure } from './utils/logger.js';
import './bootstrap-secrets.js';
import { analyticsMiddleware } from './utils/analyticsTransport.js';
import dotenv from 'dotenv';
dotenv.config();
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import express from 'express';
import proxy from 'express-http-proxy';
import jwt from 'jsonwebtoken';
import { randomUUID, createHash } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { UAParser } from 'ua-parser-js';
import { ingest } from './utils/analytics.js';
import { QUEUE_DIAGNOSTIC_EVENTS, validQueueDiagnostic } from './utils/exploreQueueDiagnosticSchema.js';
import { withGoogleIdToken, prewarmIdTokens } from './utils/googleIdToken.js';
import { loaderFactsHandler } from './utils/loaderFacts.js';

if (process.env.NODE_ENV !== 'test') installProcessErrorLogging();
export const app = express();
app.use((req, res, next) => {
  delete req.headers['x-user-id'];
  requestLogging(req, res, next);
});
app.use(analyticsMiddleware());

// Single source of truth for valid event names (docs/analytics-events.json,
// checked for drift by scripts/check-analytics-events.cjs). Only the
// 'client'-sourced subset is relevant here — server events never touch this
// route, they're tracked in-process. Read via fs rather than an ESM JSON
// import assertion to avoid Node-version-specific import syntax.
const __dirname = dirname(fileURLToPath(import.meta.url));
const analyticsEventsRegistry = JSON.parse(
  readFileSync(join(__dirname, 'docs', 'analytics-events.json'), 'utf8')
);
export const CLIENT_EVENT_ALLOWLIST = new Set(
  Object.entries(analyticsEventsRegistry)
    .filter(([key, v]) => !key.startsWith('$') && v.source === 'client')
    .map(([key]) => key)
);

// Cloud Run sits in front of this gateway behind its own load balancer, so
// without this req.ip is the LB's internal address for every request —
// making IP-based rate limiting below either bucket everyone together or
// throw on express-rate-limit's own misconfigured-trust-proxy check.
app.set('trust proxy', 1);

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth-service:5001';
const WALLET_SERVICE_URL = process.env.WALLET_SERVICE_URL || 'http://wallet-service:5003';
const GYM_SERVICE_URL = process.env.GYM_SERVICE_URL || 'http://gym-service:5004';
const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://booking-service:5005';
const BUDDY_SERVICE_URL = process.env.BUDDY_SERVICE_URL || 'http://buddy-service:5007';
const CHALLENGE_SERVICE_URL = process.env.CHALLENGE_SERVICE_URL || 'http://challenge-service:5008';
const HEALTH_SERVICE_URL = process.env.HEALTH_SERVICE_URL || 'http://health-service:5009';
const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://notification-service:5010';

// Upstream timeouts. express-http-proxy applies `timeout` as a socket idle
// timeout and answers 504 when it trips. Default 60s, configurable; the known
// slow routes (uploads, health AI / photo recognition / prescriptions) get a
// longer budget.
function positiveInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const PROXY_TIMEOUT_MS = positiveInt(process.env.GATEWAY_PROXY_TIMEOUT_MS, 60000);
const PROXY_SLOW_TIMEOUT_MS = Math.max(
  PROXY_TIMEOUT_MS,
  positiveInt(process.env.GATEWAY_PROXY_SLOW_TIMEOUT_MS, 120000),
);
const SLOW_UPLOAD_MOUNT = /^\/api\/(auth|users|gyms|buddy|health)(\/|\?|$)/;
const SLOW_HEALTH_AI = /^\/api\/health\/.*(\/ai(\/|$)|prescri|recogni|assistant|photo|guidance|report|ledger|vault)/i;
export function isSlowProxyRoute(method, url) {
  const m = String(method || '').toUpperCase();
  const path = String(url || '').split('?')[0];
  if (SLOW_HEALTH_AI.test(path)) return true;
  // multipart uploads / large writes on the mounts that raise the body limit
  return m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' && SLOW_UPLOAD_MOUNT.test(path);
}
function timedProxy(target, upstreamService, mount, opts) {
  const options = {
    ...opts,
    userResHeaderDecorator(headers, req, res, _proxyReq, proxyRes) {
      recordProxyResponse(req, proxyRes.statusCode);
      proxyRes.on('error', error => {
        recordProxyError(req, error, 'proxy_error');
        res.destroy();
      });
      return { ...headers, 'x-request-id': req.requestId };
    },
    proxyErrorHandler(error, res, next) {
      const req = res.req;
      const timeout = error.code === 'ECONNRESET';
      recordProxyError(req, error, timeout ? 'proxy_timeout' : 'proxy_error');
      if (timeout && !res.headersSent) {
        res.setHeader('X-Timeout-Reason', 'express-http-proxy reset the request.');
        res.writeHead(504, { 'Content-Type': 'text/plain' });
        return res.end();
      }
      next(error);
    },
  };
  const normal = proxy(target, { ...options, timeout: PROXY_TIMEOUT_MS });
  const slow = proxy(target, { ...options, timeout: PROXY_SLOW_TIMEOUT_MS });
  return (req, res, next) => {
    setProxyTarget(req, mount, upstreamService);
    return (isSlowProxyRoute(req.method, req.originalUrl) ? slow : normal)(req, res, next);
  };
}

// Routes that do NOT require JWT verification
const PUBLIC_ROUTES = [
  { method: 'GET', pattern: /^\/api\/buddy\/public\/[A-Fa-f0-9]{12}$/ },
  { method: 'POST', pattern: /^\/api\/auth\/(signup|login|refresh-token|logout|send-otp|verify-otp|verify-firebase-token|google|pitch-access\/check|contact|deferred-link|deferred-link\/claim)$/ },
  { method: 'GET', pattern: /^\/api\/auth\/otp-config$/ },
  { method: 'GET', pattern: /^\/api\/auth\/app-config(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/auth\/launch-status(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/auth\/jobs(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/auth\/platform-reviews(\?.*)?$/ },
  { method: 'POST', pattern: /^\/api\/auth\/jobs\/\d+\/apply$/ },
  { method: 'GET', pattern: /^\/api\/gyms(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/gyms\/nearest-distance(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+(\?.*)?$/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/slots(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/availability(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/reviews(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/subscription-plans(\/|$)/ },
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/operating-hours(\/|$)/ },
  // Also covers GET /api/gyms/:id/classes/:classId/occurrences — mutating
  // methods (POST/PUT/DELETE) aren't matched here (isPublicRoute checks
  // method too) and still require partner auth via requireRole('partner')
  // in gym-service.
  { method: 'GET', pattern: /^\/api\/gyms\/\d+\/classes(\/|$)/ },
  { method: 'POST', pattern: /^\/api\/wallet\/webhooks\/razorpay$/ },
  { method: 'POST', pattern: /^\/api\/wallet\/coaching\/webhook$/ },
  { method: 'POST', pattern: /^\/api\/events$/ },
  { method: 'GET', pattern: /^\/api\/bookings\/public\/attendance-stats(\?.*)?$/ },
  // Content, not an API resource: served straight from the gateway so all
  // clients (web BFFs + Flutter) read one canonical list.
  { method: 'GET', pattern: /^\/content\/loader-facts$/ },
  { method: 'GET', pattern: /^\/health(\/|$)/ },
];

export function isPublicRoute(method, path) {
  return PUBLIC_ROUTES.some(r => r.method === method && r.pattern.test(path));
}

export function authMiddleware(req, res, next) {
  // Never let a client inject identity/internal headers — the gateway is the only
  // component allowed to set these, derived from a verified JWT.
  delete req.headers['x-user-id'];
  delete req.headers['x-user-role'];
  delete req.headers['x-user-type'];
  delete req.headers['x-internal-key'];
  // The address the gateway itself saw. Only the deferred-link claim reads it.
  delete req.headers['x-client-ip'];
  if (req.path === '/api/auth/deferred-link/claim') req.headers['x-client-ip'] = req.ip;

  if (isPublicRoute(req.method, req.path)) return next();
  const token = req.headers['authorization']?.split(' ')[1];
  const exploreAuthFailure = () => res.status(401).json({ error: { code: 'AUTH_REQUIRED', messageKey: 'explore.error.auth_required', retryable: false, requestId: req.requestId || randomUUID() } });
  const isExplore = req.path === '/api/auth/explore' || req.path.startsWith('/api/auth/explore/');
  if (!token) return isExplore ? exploreAuthFailure() : res.status(401).json({ error: 'Unauthorized' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    req.headers['x-user-id'] = String(payload.id);
    req.headers['x-user-role'] = payload.role || '';
    req.headers['x-user-type'] = payload.type || '';
    next();
  } catch (err) {
    // An expired/invalid token is an authentication failure (401), not an
    // authorization failure (403). Returning 401 lets clients trigger their
    // refresh-token flow; 403 is reserved for authenticated-but-not-permitted.
    if (isExplore) return exploreAuthFailure();
    const expired = err.name === 'TokenExpiredError';
    return res.status(401).json({
      error: expired ? 'Token expired' : 'Invalid token',
    });
  }
}

app.use(authMiddleware);

// IP-keyed only, by necessity: express-http-proxy consumes the raw request
// body itself (via raw-body) before forwarding — see the comment on the
// /api/users mount below — so nothing upstream of the proxy can parse the
// body (e.g. to key a limiter on phone number) without breaking proxied
// request bodies downstream. This is a coarse outer backstop against one IP
// hammering many phones/accounts; auth-service's own per-phone 60s OTP
// cooldown (OtpCode table, survives cold starts/scale-out) remains the
// primary throttle for send-otp specifically.
const authAttemptLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a few minutes.' },
});
const walletAttemptLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a few minutes.' },
});
// Deliberately generous — pre-login screens fire several events in quick
// succession (screen views, OTP request+submit) from one IP/device, and this
// is a backstop against abuse, not a per-user throttle.
const eventsIngestLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many events' },
});

// Coarse per-IP backstop for the public, unauthenticated GET discovery routes
// (gym list/detail/slots/...). Generous by default (3000/min) and tunable via
// GATEWAY_PUBLIC_GET_RATE_LIMIT (0 disables). Requests that carry a bearer
// token (the mobile apps) are not counted: this targets anonymous scraping.
// Note: the website BFF calls these anonymously from shared server egress IPs,
// so raise the env value if that traffic starts seeing 429s.
const PUBLIC_GET_RATE_LIMIT = Number.isFinite(Number(process.env.GATEWAY_PUBLIC_GET_RATE_LIMIT))
  && process.env.GATEWAY_PUBLIC_GET_RATE_LIMIT !== undefined && process.env.GATEWAY_PUBLIC_GET_RATE_LIMIT !== ''
  ? Number(process.env.GATEWAY_PUBLIC_GET_RATE_LIMIT) : 3000;
const publicDiscoveryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: PUBLIC_GET_RATE_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => PUBLIC_GET_RATE_LIMIT <= 0 || Boolean(req.headers['authorization']),
  message: { error: 'Too many requests. Please slow down.' },
});

// Client replays are not dropped here. A client event_id is a stable id, and
// the analytics sink de-duplicates on the eventId derived from it below, so a
// replay is ingested with the same id and occurrence time and collapses
// downstream. An in-process cache here dropped legitimate replays after a
// restart-free window and its sweep timer kept the process (and tests) alive.
const RATE_LIMITED_ROUTES = [
  { method: 'POST', pattern: /^\/api\/auth\/(send-otp|verify-otp|login|signup|contact|refresh-token|google|verify-firebase-token)$/, limiter: authAttemptLimiter },
  { method: 'POST', pattern: /^\/api\/auth\/jobs\/\d+\/apply$/, limiter: authAttemptLimiter },
  { method: 'POST', pattern: /^\/api\/wallet\/(orders|verify)$/, limiter: walletAttemptLimiter },
  { method: 'POST', pattern: /^\/api\/wallet\/coaching\/(orders|verify|refund)$/, limiter: walletAttemptLimiter },
  { method: 'POST', pattern: /^\/api\/events$/, limiter: eventsIngestLimiter },
  { method: 'GET', pattern: /^\/api\/gyms(\/nearest-distance|\/\d+(\/(slots|availability|reviews|subscription-plans|operating-hours|classes)(\/.*)?)?)?$/, limiter: publicDiscoveryLimiter },
];
app.use((req, res, next) => {
  const match = RATE_LIMITED_ROUTES.find(r => r.method === req.method && r.pattern.test(req.path));
  if (!match) return next();
  match.limiter(req, res, next);
});

app.get('/health', (req, res) => res.json({ status: 'Gateway is healthy', timestamp: new Date().toISOString() }));

// Public, offset/limit-sliced content for loading screens. Clients keep a
// 10-in-use / 10-prefetched rolling buffer, so this must stay cheap and
// cacheable — no auth, no DB, no per-request work beyond filtering.
app.get('/content/loader-facts', loaderFactsHandler);

// Client analytics ingestion. Public (anonymous pre-login events are valid) and
// fire-and-forget — the client must never be blocked or fail on analytics. The
// app sends its own distinct_id (anon id pre-login, userId after identify).
// express.json is scoped to this route so it can't interfere with the proxied
// request bodies below. Accepts a single event or { events: [...] }.
export function eventsHandler(req, res) {
  try {
    // Parsed once per request (same header applies to every event in a
    // batch). This is a backstop, not the primary source: the apps already
    // send their own richer platform/os_version/device_model directly, so
    // these only fill gaps (website traffic, or any future client that
    // forgets a field) — never overwrite what the client already sent.
    const userAgent = req.headers['user-agent'];
    const ip = req.ip;
    const uaResult = userAgent ? new UAParser(userAgent).getResult() : null;
    const uaProps = uaResult && {
      os_name: uaResult.os.name,
      os_version: uaResult.os.version,
      browser_name: uaResult.browser.name,
      browser_version: uaResult.browser.version,
      device_type: uaResult.device.type || 'desktop',
    };

    const body = req.body || {};
    const list = Array.isArray(body.events) ? body.events : [body];
    // Drops stay invisible to the caller (still 202) but are counted per reason
    // and logged once per request, so a client that is silently rejected shows
    // up in Cloud Run logs instead of as an unexplained gap in the warehouse.
    const drops = Object.create(null);
    const drop = (reason) => { drops[reason] = (drops[reason] || 0) + 1; };
    for (const e of list) {
      if (!e || typeof e.event !== 'string') { drop('malformed'); continue; }
      // Silently drop anything not in the registry — never tell the caller
      // which names are valid, that just makes probing easier. Still 202.
      if (!CLIENT_EVENT_ALLOWLIST.has(e.event)) {
        drop('not_allowlisted');
        continue;
      }
      if (typeof e.distinct_id !== 'undefined' && (typeof e.distinct_id !== 'string' || e.distinct_id.length > 200)) continue;
      const properties = e.properties;
      if (properties != null && (typeof properties !== 'object' || Array.isArray(properties))) continue;
      if (e.event_id !== undefined && typeof e.event_id !== 'string') { drop('event_id_not_string'); continue; }
      const occurrence = typeof e.occurred_at === 'string' ? Date.parse(e.occurred_at) : NaN;
      if (e.event_id !== undefined && !Number.isFinite(occurrence)) { drop('occurred_at_missing_or_invalid'); continue; }
      if (e.event_id !== undefined && (occurrence > Date.now()+300000 || occurrence < Date.now()-7*86400000)) { drop('occurred_at_out_of_window'); continue; }
      const eventId = e.event_id ? 'client:' + createHash('sha256').update(JSON.stringify([e.distinct_id,e.event,e.event_id])).digest('hex') : undefined;

      if (QUEUE_DIAGNOSTIC_EVENTS.has(e.event)) {
        // Separate default-off activation gate: schema registration is not
        // approval of deployed retention/erasure or device acceptance.
        if (process.env.EXPLORE_QUEUE_DIAGNOSTICS !== 'true' ||
            typeof e.distinct_id !== 'string' || !e.distinct_id.trim() ||
            !validQueueDiagnostic(e.event, properties)) continue;
        // Preserve exactly the coarse seven fields. No IP/UA/device enrichment.
        ingest({ event: e.event, distinctId: e.distinct_id, properties: { ...properties }, source: 'client', ...(eventId ? { eventId, timestamp: e.occurred_at } : {}) });
        continue;
      }

      const enriched = { ...(properties || {}) };
      if (userAgent && enriched.user_agent == null) enriched.user_agent = userAgent;
      if (uaProps) {
        for (const [key, value] of Object.entries(uaProps)) {
          if (value != null && enriched[key] == null) enriched[key] = value;
        }
      }
      if (ip && enriched.ip == null) enriched.ip = ip;

      ingest({ event: e.event, distinctId: e.distinct_id, properties: enriched, source: 'client', ...(eventId ? { eventId, timestamp: e.occurred_at } : {}) });
    }
    if (Object.keys(drops).length) {
      // Structured so Cloud Run indexes it as a WARNING with queryable fields.
      console.warn(JSON.stringify({
        severity: 'WARNING',
        message: 'client_events_dropped',
        service: 'gateway',
        event: 'client_events_dropped',
        requestId: req.requestId,
        received: list.length,
        drops,
      }));
    }
  } catch (error) {
    warnFailure('client_events_ingest_failed', error);
  }
  res.status(202).json({ ok: true });
}

app.post('/api/events', express.json({ limit: '128kb' }), eventsHandler);

// Each proxy call attaches a Google ID token scoped to that specific backend
// service's URL (see utils/googleIdToken.js) — on Cloud Run this is what lets
// each service's IAM invoker check confirm the call genuinely came from this
// gateway, rather than trusting the x-user-id headers alone. No-ops locally.
app.use('/api/auth', timedProxy(AUTH_SERVICE_URL, 'auth-service', '/api/auth', {
  proxyReqOptDecorator: withGoogleIdToken(AUTH_SERVICE_URL),
  // Raised for the same reason as /api/users and /api/gyms below — this
  // mount now also carries the careers page's resume-upload multipart body.
  limit: '15mb',
}));
// express-http-proxy buffers the whole request body itself (via raw-body)
// before forwarding, with its own default limit far smaller than the
// multipart uploads these two routes carry (gym photos/docs, profile
// pictures) — raised to match the receiving service's own multer cap so
// that cap is what actually rejects an oversized file, not this proxy
// buffer failing first with an unparseable HTML error.
app.use('/api/users', timedProxy(AUTH_SERVICE_URL, 'auth-service', '/api/users', {
  proxyReqPathResolver: req => '/users' + req.url,
  proxyReqOptDecorator: withGoogleIdToken(AUTH_SERVICE_URL),
  limit: '15mb',
}));
app.use('/api/wallet', timedProxy(WALLET_SERVICE_URL, 'wallet-service', '/api/wallet', {
  proxyReqOptDecorator: withGoogleIdToken(WALLET_SERVICE_URL),
}));
app.use('/api/gyms', timedProxy(GYM_SERVICE_URL, 'gym-service', '/api/gyms', {
  proxyReqOptDecorator: withGoogleIdToken(GYM_SERVICE_URL),
  limit: '15mb',
}));
app.use('/api/bookings', timedProxy(BOOKING_SERVICE_URL, 'booking-service', '/api/bookings', {
  proxyReqOptDecorator: withGoogleIdToken(BOOKING_SERVICE_URL),
}));
// Buddy matchmaking: no public routes (nothing added to PUBLIC_ROUTES above)
// — discovery/swipes/matches/chat all require a verified JWT. Raised limit
// to match the multi-photo profile upload, same reasoning as /api/gyms.
app.use('/api/buddy', timedProxy(BUDDY_SERVICE_URL, 'buddy-service', '/api/buddy', {
  proxyReqOptDecorator: withGoogleIdToken(BUDDY_SERVICE_URL),
  limit: '15mb',
}));
// Gamification suite (badges/streaks/coins/challenges): no public routes —
// same posture as buddy-service, everything requires a verified JWT. Plain
// JSON only (no uploads), so no raised limit needed.
app.use('/api/challenges', timedProxy(CHALLENGE_SERVICE_URL, 'challenge-service', '/api/challenges', {
  proxyReqOptDecorator: withGoogleIdToken(CHALLENGE_SERVICE_URL),
}));
// Health & Activity (exercise records, routines, workout sessions, device
// health sync): no public routes — same posture as /api/challenges and
// /api/buddy, everything requires a verified JWT. Raised limit: this mount now
// carries the workout-photo multipart upload (POST /sessions/:id/photo), which
// must reach health-service's own multer cap rather than fail first in this
// proxy's smaller default body buffer.
app.use('/api/health', timedProxy(HEALTH_SERVICE_URL, 'health-service', '/api/health', {
  proxyReqOptDecorator: withGoogleIdToken(HEALTH_SERVICE_URL),
  limit: '15mb',
}));

app.use('/api/notifications', (req, res, next) => {
  const campaignRoute = /^\/admin\/(?:options|campaigns(?:\/[a-f0-9-]{36}(?:\/(?:status|test|runs))?)?)$/i;
  if (req.path === '/events' || campaignRoute.test(req.path)) return next();
  res.sendStatus(404);
}, timedProxy(NOTIFICATION_SERVICE_URL, 'notification-service', '/api/notifications', {
  proxyReqOptDecorator: withGoogleIdToken(NOTIFICATION_SERVICE_URL),
  limit: '24kb',
}));

app.use(createErrorHandler());

const PORT = process.env.PORT || process.env.GATEWAY_PORT || 5000;

// Fail fast at boot if the gateway's own identity trust anchor is missing:
// every proxied route verifies tokens against JWT_SECRET, and a gateway
// without it would boot "fine" and then 500 on every single authenticated
// request (or worse, accept nothing at all — jwt.verify throws on an
// undefined secret). A clear startup error beats an opaque container crash.
if (!process.env.JWT_SECRET) {
  throw new Error('Gateway boot aborted: JWT_SECRET is not set (see .env.dev.example / SECRETS_JSON).');
}

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => console.log(`Gateway running on port ${PORT}`));
  void prewarmIdTokens([AUTH_SERVICE_URL, WALLET_SERVICE_URL, GYM_SERVICE_URL, BOOKING_SERVICE_URL,
    BUDDY_SERVICE_URL, CHALLENGE_SERVICE_URL, HEALTH_SERVICE_URL]);
}
