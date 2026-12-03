import { AsyncLocalStorage } from 'node:async_hooks';
import { writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { STATUS_CODES } from 'node:http';

const packageName = createRequire(import.meta.url)('../package.json').name;
const service = packageName === 'phool-gobhi-gateway' ? 'gateway' : packageName;
const requests = new AsyncLocalStorage();
const requestIdPattern = /^(?![a-f\d]{24,}$)(?!\d{4,}$)[a-z\d][a-z\d_-]{0,63}$/i;
const safeId = value => typeof value === 'string' && requestIdPattern.test(value) && value.trim() === value;
const observedStatus = status => status >= 500 || [401, 403, 429].includes(status);
const ownError = Symbol('requestError');
const routePath = Symbol('routePath');
const responseObserved = Symbol('responseObserved');
const warningErrors = Symbol('warningErrors');
const upstream = Symbol('upstream');

export function errorStatus(error) {
  const status = error?.status ?? error?.statusCode;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

function redactMessage(error) {
  // Parser and HTTP client errors can contain entire bodies, headers or URLs.
  if (error?.type === 'entity.parse.failed') return 'Malformed request JSON';
  if (error?.type === 'entity.too.large') return 'Request body exceeded size limit';
  if (error?.isAxiosError || error?.name === 'GaxiosError') {
    const status = error.response?.status;
    return Number.isInteger(status) ? `Upstream HTTP request failed with status ${status}` : 'Upstream HTTP request failed';
  }
  if (typeof error?.code === 'string' && /^(?:auth|messaging|app)\//.test(error.code)) {
    return 'Identity or messaging provider failed';
  }
  const detail = error?.message ?? error?.error;
  if (typeof detail !== 'string') return 'No safe error message available';
  let message = detail.slice(0, 8192).replace(/https?:\/\/[^\s]+|postgres(?:ql)?:\/\/[^\s]+/gi, '[redacted]');
  if (error.name?.startsWith?.('PrismaClient')) {
    // Prisma's pretty error formatter can print the invocation and its inputs.
    // Keep a known diagnostic line, when present, alongside its stable code.
    if (/Failed to deserialize column of type ['"`]?void\b/i.test(message)) {
      return 'Failed to deserialize column of type void';
    }
    message = message.match(/Failed to deserialize column of type [^\r\n]+|Unique constraint failed[^\r\n]*|Can't reach database server[^\r\n]*/i)?.[0]
      ?? 'Prisma operation failed';
  } else if (/[\r\n{}]|\b(?:body|payload|headers|authorization|cookie|token|otp|signature|password|secret|api[-_ ]?key)\s*[:=]/i.test(message)) {
    return 'Error message withheld because it may contain sensitive data';
  }
  return message
    .replace(/\?[^\s]*/g, '[redacted]')
    .replace(/\b(?:bearer|basic)\s+\S+/gi, '[redacted]')
    .replace(/\b(?:token|otp|signature|password|secret|cookie)\s+[^\s]+/gi, '[redacted]')
    .replace(/[\w.%+\-]+@[\w.\-]+\.[a-z]{2,}/gi, '[redacted]')
    .replace(/\+?\d[\d ().-]{5,}\d/g, '[redacted]')
    .replace(/\b\d{4,8}\b/g, '[redacted]')
    .replace(/\b[a-z\d_-]{24,}(?:\.[a-z\d_-]+)*/gi, '[redacted]')
    .replace(/(["'`])[^"'\x60]*\1/g, '[redacted]')
    .slice(0, 1024);
}

function errorFields(error, status) {
  if (!error) return { errorName: null, errorMessage: null, errorCode: null };
  error = error.cause && typeof error.cause === 'object' ? error.cause : error;
  const name = typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error';
  const rawCode = error.code ?? error.errorCode;
  const code = typeof rawCode === 'string' &&
    (/^(?:P\d{4}|[A-Z][A-Z0-9_]{1,39}|[a-z]+\/[a-z-]+)$/.test(rawCode) ||
      (name === 'DatabaseError' && /^[0-9A-Z]{5}$/.test(rawCode))) ? rawCode : null;
  const message = redactMessage(error);
  const fields = { errorName: name, errorMessage: message, errorCode: code };
  if (status >= 500 && typeof error.stack === 'string') {
    // Keep only source locations. The first stack line repeats the raw message,
    // and V8 can include argument values in frame names (e.g. Promise.all).
    const frames = error.stack.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 20)
      .map(line => line.match(/([\w.-]+\.(?:m?js|cjs|ts)|node:[\w/:.-]+):\d+:\d+\)?$/)?.[0].replace(/\)$/, ''))
      .filter(Boolean);
    fields.stack = [`${name}: ${message}`, ...frames.map(frame => `    at ${frame}`)].join('\n');
  }
  return fields;
}

function matchedRoute(req) {
  const path = req?.route?.path;
  return typeof path === 'string' ? (req.baseUrl || '') + path : null;
}

function writeEvent({ req = requests.getStore(), event, status = 500, error, upstreamService, sync = false }) {
  const userId = req?.userId ?? req?.user?.id ?? req?.headers?.['x-user-id'];
  const entry = {
    severity: status >= 500 ? 'ERROR' : 'WARNING',
    message: event.replaceAll('_', ' '),
    service,
    event,
    method: /^[A-Z]{1,16}$/.test(req?.method) ? req.method : null,
    // Router paths are templates. Unmatched URLs and path parameters can
    // contain reset tokens and other sensitive values.
    path: req?.[upstream]?.mount ?? req?.[routePath] ?? matchedRoute(req),
    status,
    requestId: req?.requestId ?? null,
    ...(/^[1-9]\d{0,15}$/.test(userId) ? { userId: Number(userId) } : {}),
    ...(upstreamService ? { upstreamService } : {}),
    ...errorFields(error, status),
    durationMs: Number.isFinite(req?.logStartedAt) ? Math.round(performance.now() - req.logStartedAt) : null,
  };
  const line = JSON.stringify(entry) + '\n';
  if (sync) writeSync(2, line);
  else process.stderr.write(line);
}

export function recordRequestError(error, req = requests.getStore()) {
  if (!req) return;
  req[routePath] ??= matchedRoute(req);
  req[ownError] = error || new Error('Request failed without an Error object');
}

export function warnFailure(event, error) {
  const req = requests.getStore();
  if (req && error && typeof error === 'object') {
    req[warningErrors] ??= new WeakSet();
    if (req[warningErrors].has(error)) return;
    req[warningErrors].add(error);
  }
  writeEvent({ req, event, error, status: null });
}

export function logFailure(event, error) {
  writeEvent({ event, error });
}

export function setProxyTarget(req, mount, upstreamService) {
  req[upstream] = { mount, service: upstreamService };
}

export function recordProxyResponse(req, status) {
  req[upstream].status = status;
}

export function recordProxyError(req, error, event) {
  req[upstream].event = event;
  recordRequestError(error, req);
}

export function requestLogging(req, res, next) {
  const supplied = req.headers['x-request-id'];
  req.requestId = safeId(supplied) ? supplied : globalThis.crypto.randomUUID();
  req.headers['x-request-id'] = req.requestId;
  req.logStartedAt = performance.now();
  res.setHeader('x-request-id', req.requestId);

  const json = res.json;
  res.json = function (body) {
    if (res.statusCode >= 500 && body && typeof body.error === 'string') {
      const cause = req[ownError];
      // Some legacy controllers put a thrown exception's text directly into
      // the response. Keep explicit public messages and suppress raw errors.
      const rawError = body.error === cause?.message || body.error === cause?.cause?.message || body.error === cause?.error?.description;
      body = { ...body, error: rawError ? 'Server error' : body.error, requestId: req.requestId };
    }
    return json.call(this, body);
  };

  function logResponse() {
    req[responseObserved] = true;
    const proxy = req[upstream];
    const error = req[ownError];
    const status = error && !res.writableFinished && res.statusCode < 400
      ? errorStatus(error)
      : res.headersSent || res.writableFinished ? res.statusCode : error ? errorStatus(error) : null;
    const upstreamFailure = proxy?.status === status && status >= 400 && ![400, 404].includes(status);
    // Older handlers sometimes map infrastructure exceptions to 400/404.
    // Keep their contract while reporting recognizable unexpected failures.
    const cause = error?.cause ?? error;
    const unexpected = status >= 400 && (cause?.name === 'TypeError' || cause?.isAxiosError ||
      (cause?.name?.startsWith?.('PrismaClient') && cause.code !== 'P2002'));
    const recovered = error && status > 0 && status < 400;
    if (!observedStatus(status) && !upstreamFailure && !unexpected && !recovered) return;
    writeEvent({
      req, status, upstreamService: proxy?.service,
      event: proxy?.event ?? (upstreamFailure ? 'upstream_error' : 'request_error'),
      error: error ?? (status >= 500 && !upstreamFailure ? new Error(`HTTP ${status} ${STATUS_CODES[status] || 'failure'}`) : null),
    });
  }
  // close also fires after finish. Register only one terminal emission.
  res.once('close', logResponse);
  return requests.run(req, next);
}

export function createErrorHandler(formatResponse) {
  return function errorHandler(error, req, res, next) {
    recordRequestError(error, req);
    if (res.headersSent) {
      // Express's default handler writes unsanitized stacks after a partial
      // response. Close the response and record the failure ourselves.
      if (req[responseObserved]) {
        writeEvent({ req, event: 'request_error', error, status: errorStatus(error) });
        return;
      }
      return res.destroy();
    }
    const status = errorStatus(error);
    if (formatResponse && formatResponse(error, req, res, status)) return;
    res.status(status).json({ error: status >= 500 ? 'Server error' : error?.message || 'Server error' });
  };
}

const processHandlers = Symbol.for('phool-gobhi.errorLogging.processHandlers');
export function installProcessErrorLogging() {
  if (process[processHandlers]) return;
  process[processHandlers] = true;
  process.on('unhandledRejection', error => {
    writeEvent({ event: 'unhandled_rejection', error: error ?? new Error('Unhandled rejection'), sync: true });
    process.exit(1);
  });
  // Monitoring preserves Node's fatal exit semantics. Exit explicitly after
  // writing so Node does not print the original, unredacted exception.
  process.on('uncaughtException', error => {
    writeEvent({ event: 'uncaught_exception', error, sync: true });
    process.exit(1);
  });
}
