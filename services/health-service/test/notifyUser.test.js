import assert from 'node:assert/strict';
import test from 'node:test';

test('a push is reported as not sent only when that is certain', async (t) => {
  t.mock.module('../utils/googleIdToken.js', { exports: { googleIdTokenHeader: async () => ({}) } });
  const previous = process.env.NOTIFICATION_SERVICE_URL;
  process.env.NOTIFICATION_SERVICE_URL = 'https://notifications.test';
  t.after(() => {
    if (previous === undefined) delete process.env.NOTIFICATION_SERVICE_URL;
    else process.env.NOTIFICATION_SERVICE_URL = previous;
  });
  t.mock.method(console, 'error', () => {});
  const { notifyUser } = await import('../utils/notifyUser.js');
  const reply = t.mock.method(globalThis, 'fetch');
  const push = () => notifyUser(1, {
    title: 'a', body: 'b', data: { type: 'health_nudge', nudge: 'log', route: 'open' },
  });

  reply.mock.mockImplementation(async () => Response.json({ sent: true }));
  assert.equal(await push(), 'sent');
  reply.mock.mockImplementation(async () => Response.json({ sent: false }));
  assert.equal(await push(), 'not_sent');
  reply.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  assert.equal(await push(), 'unknown');
  reply.mock.mockImplementation(async () => { throw new Error('timed out'); });
  assert.equal(await push(), 'unknown');
});
