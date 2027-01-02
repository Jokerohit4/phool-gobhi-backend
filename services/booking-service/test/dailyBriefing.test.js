// composeDailyBriefing — the pure body-builder behind the 9am IST partner
// briefing push. Same convention as memberActivity.test.js: bookingService's
// heavy dependencies are mocked once so the job and its formatter can be tested.
import { test } from 'node:test';
import assert from 'node:assert/strict';

let composeDailyBriefing, sendDailyBriefings;
const groupByCalls = [];
const messages = new Map();
let inFlight = 0;
let maxInFlight = 0;

test('setup: mock dependencies once, import bookingService once', async (t) => {
  t.mock.module('@prisma/client', {
    exports: { PrismaClient: class {
      booking = { groupBy: async (query) => {
        groupByCalls.push(query);
        if (query.where.createdAt) return Array.from({ length: 10 }, (_, i) => ({ gymId: i + 1 }));
        if (query._sum) return [{ gymId: 1, _sum: { amount: 120 } }];
        if (query.by.length === 1) return [{ gymId: 1, _count: 2 }];
        return [
          { gymId: 1, date: '2026-12-15', startTime: '18:00', _count: 3 },
          { gymId: 1, date: '2026-12-22', startTime: '18:30', _count: 4 },
          { gymId: 1, date: '2026-12-22', startTime: '16:00', _count: 6 },
        ];
      } };
      memberAttendance = { groupBy: async (query) => {
        groupByCalls.push(query);
        return [{ gymId: 1, _count: 1 }];
      } };
    }, Prisma: {} },
  });
  t.mock.module('axios', {
    exports: { default: {} },
  });
  t.mock.module(new URL('../utils/googleIdToken.js', import.meta.url).href, {
    exports: { googleIdTokenHeader: async () => ({}) },
  });
  t.mock.module(new URL('../utils/notifyPartner.js', import.meta.url).href, {
    exports: { notifyPartner: async () => {}, sendPartnerPush: async (gymId, title, body) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      messages.set(gymId, body);
      return true;
    } },
  });
  ({ composeDailyBriefing, sendDailyBriefings } = await import('../services/bookingService.js'));
  assert.equal(typeof composeDailyBriefing, 'function');
});

test('briefing queries are batched by gym and notifications use bounded concurrency', async () => {
  assert.deepEqual(await sendDailyBriefings(), { sent: 10, gyms: 10, failures: [] });
  assert.equal(groupByCalls.length, 5);
  for (const { where } of groupByCalls.slice(1)) assert.equal(where.gymId.in.length, 10);
  assert.equal(messages.get(1), 'Yesterday: ₹120 in bookings · 3 check-ins. Busiest: Tue 6pm');
  assert.equal(messages.get(2), 'No check-ins yesterday — share your gym to fill today.');
  assert.ok(maxInFlight > 1 && maxInFlight <= 8);
});

test('money and check-ins both present, with peak', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 1239.6, checkins: 14, peak: { weekday: 2, hour: 18, count: 9 } }),
    'Yesterday: ₹1240 in bookings · 14 check-ins. Busiest: Tue 6pm',
  );
});

test('check-ins only, no revenue', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 0, checkins: 3, peak: null }),
    'Yesterday: 3 check-ins',
  );
});

test('revenue only', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 500, checkins: 0, peak: null }),
    'Yesterday: ₹500 in bookings',
  );
});

test('one check-in stays singular', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 0, checkins: 1, peak: null }),
    'Yesterday: 1 check-in',
  );
});

test('zero day nudges instead of reporting zeros', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 0, checkins: 0, peak: null }),
    'No check-ins yesterday — share your gym to fill today.',
  );
});

test('peak with zero count is not appended', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 100, checkins: 2, peak: { weekday: 0, hour: 0, count: 0 } }),
    'Yesterday: ₹100 in bookings · 2 check-ins',
  );
});

test('midnight peak formats as 12am, noon as 12pm', () => {
  assert.equal(
    composeDailyBriefing({ revenue: 0, checkins: 1, peak: { weekday: 3, hour: 0, count: 4 } }),
    'Yesterday: 1 check-in. Busiest: Wed 12am',
  );
  assert.equal(
    composeDailyBriefing({ revenue: 0, checkins: 1, peak: { weekday: 3, hour: 12, count: 4 } }),
    'Yesterday: 1 check-in. Busiest: Wed 12pm',
  );
});
