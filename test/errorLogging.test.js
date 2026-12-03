import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createErrorHandler, requestLogging } from '../utils/logger.js';

async function serve(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function captureLogs(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', line => {
    assert.equal(line.split('\n').length, 2);
    lines.push(JSON.parse(line));
    return true;
  });
  return lines;
}

test('error logging allowlists fields, redacts error text and preserves the route template', async t => {
  const lines = captureLogs(t);
  const app = express();
  app.use(requestLogging);
  app.use(express.json());
  app.post('/items/:code', async req => {
    const error = new Error('Connection failed for sample@example.net +91 98765 43210 at https://host.test/items?password=query-secret');
    error.code = 'ECONNREFUSED';
    error.config = { headers: req.headers, data: req.body };
    error.response = { data: { secret: 'private-response-body' } };
    throw error;
  });
  app.use(createErrorHandler());
  const url = await serve(t, app);
  const response = await fetch(url + '/items/private-path-token?example=private-query', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-request-id': 'quote-this-id',
      'authorization': 'Bearer private-auth-token',
      'cookie': 'session=private-cookie',
      'x-razorpay-signature': 'private-signature',
    },
    body: JSON.stringify({ otp: '231441', note: 'private-request-body' }),
  });
  assert.deepEqual(await response.json(), { error: 'Server error', requestId: 'quote-this-id' });
  assert.equal(response.headers.get('x-request-id'), 'quote-this-id');
  assert.equal(lines.length, 1);
  const [entry] = lines;
  assert.deepEqual(Object.keys(entry).sort(), ['durationMs', 'errorCode', 'errorMessage', 'errorName', 'event', 'message', 'method', 'path', 'requestId', 'service', 'severity', 'stack', 'status']);
  assert.equal(entry.severity, 'ERROR');
  assert.equal(entry.event, 'request_error');
  assert.equal(entry.path, '/items/:code');
  assert.equal(entry.status, 500);
  assert.equal(entry.errorCode, 'ECONNREFUSED');
  assert.equal(entry.requestId, 'quote-this-id');
  assert.match(entry.errorMessage, /Connection failed/);
  assert.match(entry.stack, /errorLogging\.test\.js:\d+/);
  assert.doesNotMatch(JSON.stringify(entry), /private-|sample@example|98765|231441|query-secret/);
});

test('validation failures stay quiet and auth failures are warnings without stacks', async t => {
  const lines = captureLogs(t);
  const app = express();
  app.use(requestLogging);
  app.get('/validation', async () => { throw Object.assign(new Error('Missing input'), { status: 400 }); });
  app.get('/auth', async () => { throw Object.assign(new Error('Authentication required'), { status: 401 }); });
  app.use(createErrorHandler());
  const url = await serve(t, app);
  for (const [path, status] of [['validation', 400], ['auth', 401]]) {
    const response = await fetch(url + '/' + path, { headers: { 'x-request-id': 'bad@id.example' } });
    assert.equal(response.status, status);
    assert.match(response.headers.get('x-request-id'), /^[a-f\d-]{36}$/);
    assert.equal(Object.hasOwn(await response.json(), 'requestId'), false);
  }
  assert.equal(lines.length, 1);
  assert.equal(lines[0].severity, 'WARNING');
  assert.equal(lines[0].status, 401);
  assert.equal(Object.hasOwn(lines[0], 'stack'), false);
});

test('gateway forwards and echoes request IDs and records upstream 5xx and timeouts', async t => {
  const lines = captureLogs(t);
  const upstream = express();
  upstream.use(requestLogging);
  upstream.get('/failure', async () => { throw new Error('Upstream failed'); });
  upstream.get('/unexpected', (_req, res) => res.sendStatus(418));
  upstream.get('/timeout', () => {});
  upstream.use(createErrorHandler());
  const target = await serve(t, upstream);
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'request-logging-test-secret';
  process.env.WALLET_SERVICE_URL = target;
  process.env.GATEWAY_PROXY_TIMEOUT_MS = '250';
  const { app } = await import('../index.js');
  const gateway = await serve(t, app);
  const token = jwt.sign({ id: 17 }, process.env.JWT_SECRET);
  const response = await fetch(gateway + '/api/wallet/failure?email=private-query', {
    headers: { authorization: `Bearer ${token}`, 'x-request-id': 'upstream-test-id' },
  });
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('x-request-id'), 'upstream-test-id');
  assert.equal((await response.json()).requestId, 'upstream-test-id');
  const related = lines.filter(line => line.requestId === 'upstream-test-id');
  assert.equal(related.length, 2);
  assert.ok(related.some(line => line.event === 'request_error' && line.path === '/failure' && line.userId === 17));
  assert.ok(related.some(line => line.event === 'upstream_error' && line.status === 500 && line.upstreamService === 'wallet-service'));
  const unexpected = await fetch(gateway + '/api/wallet/unexpected', {
    headers: { authorization: `Bearer ${token}`, 'x-request-id': 'upstream-unexpected-id' },
  });
  assert.equal(unexpected.status, 418);
  await unexpected.text();
  const warnings = lines.filter(line => line.requestId === 'upstream-unexpected-id');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, 'upstream_error');
  assert.equal(warnings[0].severity, 'WARNING');
  assert.equal(Object.hasOwn(warnings[0], 'stack'), false);
  const timeout = await fetch(gateway + '/api/wallet/timeout', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(timeout.status, 504);
  assert.equal(await timeout.text(), '');
  const timeoutId = timeout.headers.get('x-request-id');
  assert.ok(timeoutId);
  const timeoutLogs = lines.filter(line => line.requestId === timeoutId);
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0].event, 'proxy_timeout');
  assert.equal(timeoutLogs[0].errorCode, 'ECONNRESET');
});

test('fatal process errors emit one redacted record and exit nonzero', () => {
  const logger = new URL('../utils/logger.js', import.meta.url).href;
  for (const [event, script] of [
    ['uncaught_exception', "setImmediate(() => { throw new Error('Authorization: secret-value'); });"],
    ['unhandled_rejection', "Promise.reject(new Error('Cookie: secret-value'));"],
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { installProcessErrorLogging } from ${JSON.stringify(logger)}; installProcessErrorLogging(); ${script}`,
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /secret-value/);
    const entry = JSON.parse(result.stderr);
    assert.equal(entry.event, event);
    assert.equal(entry.severity, 'ERROR');
    assert.equal(entry.requestId, null);
    assert.match(entry.stack, /^Error:/);
  }
});
