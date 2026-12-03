import assert from 'node:assert/strict';
import test from 'node:test';
import { healthNudgeMessage } from '../push.js';

test('health pushes carry recipient scope and a route without biometrics or gym identity', () => {
  const copy = { title: 'Ready for another visit?', body: 'Check in when you arrive.',
    nudge: 'comeback', route: '/selfCheckIn', gymId: 15, score: 78 };
  const message = healthNudgeMessage(copy, 42, 'test-token');
  assert.deepEqual(message.data, {
    type: 'health_nudge', nudge: 'comeback', route: '/selfCheckIn', recipientId: '42',
  });
  assert.deepEqual(message.notification, { title: copy.title, body: copy.body });
});
