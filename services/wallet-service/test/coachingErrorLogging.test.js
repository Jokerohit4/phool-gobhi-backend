import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { extractUser } from '../middleware/requireAuth.js';
import { createErrorHandler, requestLogging } from '../utils/logger.js';

test('GET /coaching/mine records the exception caught by the coaching wrapper', async t => {
  const error = Object.assign(new Error("Raw query failed.\nFailed to deserialize column of type 'void'."), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2010',
  });
  t.mock.module('../db/prisma.js', {
    exports: {
      default: {
        coachingOrder: { findMany: async () => [] },
        $transaction: async fn => fn({ $executeRaw: async () => { throw error; } }),
      },
    },
  });
  const { default: coaching } = await import('../routes/coaching.js');
  const entries = [];
  t.mock.method(process.stderr, 'write', line => { entries.push(JSON.parse(line)); return true; });
  const app = express();
  app.use(requestLogging);
  app.use(extractUser);
  app.use('/coaching', coaching);
  app.use(createErrorHandler());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/coaching/mine?otp=123456`, {
    headers: { 'x-user-id': '7', 'x-user-role': 'customer', 'x-request-id': 'wallet-regression' },
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'Could not complete this request right now. Please try again.',
    requestId: 'wallet-regression',
  });
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.service, 'wallet-service');
  assert.equal(entry.event, 'request_error');
  assert.equal(entry.severity, 'ERROR');
  assert.equal(entry.path, '/coaching/mine');
  assert.equal(entry.userId, 7);
  assert.equal(entry.errorCode, 'P2010');
  assert.equal(entry.errorMessage, 'Failed to deserialize column of type void');
  assert.match(entry.stack, /coachingErrorLogging\.test\.js/);
});
