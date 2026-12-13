// Onboarding pays no reward: older app builds may still call the route, and it
// must credit nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const credits = [];
let claimOnboardingRewardService;
let ONBOARDING_COIN_REWARDS;

test('setup: mock the coin ledger, import the service', async (t) => {
  t.mock.module(new URL('../services/coinLedgerService.js', import.meta.url).href, {
    exports: {
      creditCoinsService: async (...args) => { credits.push(args); return { balance: 10 }; },
    },
  });
  ({ claimOnboardingRewardService, ONBOARDING_COIN_REWARDS } = await import('../services/onboardingRewardService.js'));
});

test('every known step answers amount 0 and credits nothing', async () => {
  credits.length = 0;
  for (const step of Object.keys(ONBOARDING_COIN_REWARDS)) {
    const result = await claimOnboardingRewardService(7, step);
    assert.equal(result.amount, 0);
  }
  assert.equal(credits.length, 0);
});

test('an unknown step is refused and pays nothing', async () => {
  credits.length = 0;
  await assert.rejects(() => claimOnboardingRewardService(7, 'anything'), (e) => e.status === 400);
  assert.equal(credits.length, 0);
});
