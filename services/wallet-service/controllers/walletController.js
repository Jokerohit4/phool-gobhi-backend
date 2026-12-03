import { recordRequestError, warnFailure } from '../utils/logger.js';
import { settleCoachingPayment, markCoachingPaymentFailed } from '../services/coachingService.js';
import {
  createWalletService,
  getWalletService,
  getWalletTransactionsService,
  getWalletTransactionsPageService,
  creditWalletService,
  debitWalletService,
  getPartnerBalancesService,
  getPayoutHistoryService,
  payoutWalletService,
  createRazorpayOrderService,
  getRazorpayOrderService,
  updateRazorpayOrderStatusService,
  claimRazorpayOrderService,
  ensurePaymentCapturedService,
  purchaseSubscriptionWithWallet,
  getActiveSubscriptionService,
  getGiftEligibleLapsedSubscription,
  redeemGiftDayService,
  processLapsedSubscriptionsService,
  getGiftBonusPayoutsAnalyticsService,
  getMySubscriptionsService,
  ackGiftRevealService,
  getTransactionByIdempotencyKeyService,
  getGymCity,
  getUserLinkedGymId,
  reconcilePendingRazorpayOrdersService,
  getWalletTopupConfigCached,
  updateWalletTopupConfig,
  getSubscriptionSummaryByGymService,
  getCustomerIdsWithPurchasedSubscriptionService,
  getSubscriptionsForGymService,
  assertPartnerOwnsGym,
  recordPendingBankSettlementService,
  reverseNetworkBankSettlementService,
  getPendingBankSettlementsService,
  settleBankSettlementsService,
  getMyBankSettlementsService,
  computeAttendanceSaasBillService,
  computeAttendanceSaasBillsService,
  applyAttendanceSaasBillService,
} from '../services/walletService.js';
import { creditReferralService, reconcileReferralPayoutsService, REFERRAL_CREDIT_KEY_PREFIX } from '../services/referralService.js';
import * as exportService from '../services/exportService.js';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { track } from '../utils/analytics.js';
import { errorBody } from '../utils/configConcurrency.js';
import { parseLimit, parseCursor } from '../utils/pagination.js';
import { runReconcileThrottled, clearReconcileThrottle } from '../utils/reconcileThrottle.js';

const TRANSACTIONS_DEFAULT_LIMIT = 50;
const TRANSACTIONS_MAX_LIMIT = 100;

// Lazy Razorpay top-up reconcile for the wallet read paths, throttled to once
// per user per 30s (cleared on order create / verify / webhook so a just-paid
// user is never delayed). Best-effort: never throws, and a reconcile that
// throws is not recorded as done. Resolves to the reconcile summary, or null
// when skipped/failed.
async function lazyReconcile(userId) {
  try {
    const out = await runReconcileThrottled(userId, () => reconcilePendingRazorpayOrdersService({ userId }));
    return out.skipped ? null : out.result;
  } catch (err) {
    warnFailure('wallet_reconciliation_deferred', err);
    return null;
  }
}

// Buffer-length mismatch makes crypto.timingSafeEqual throw rather than
// return false, so a shorter/longer signature must be treated as "not
// equal" before ever reaching the constant-time comparison.
function safeEqualHex(a, b) {
  const bufA = Buffer.from(a || '', 'utf8');
  const bufB = Buffer.from(b || '', 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const createWallet = async (req, res) => {
  try {
    const { userId, userType } = req.body;
    const wallet = await createWalletService(userId, userType);
    res.status(201).json({ data: wallet });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

export const getMyWallet = async (req, res) => {
  try {
    // Lazy Razorpay top-up reconciliation — a customer opening their wallet
    // is the exact moment a paid-but-unsettled top-up should land, so settle
    // any stale PENDING orders first. Best-effort and never allowed to break
    // the wallet read: a DB or Razorpay hiccup here must not 500 the balance.
    // The wallet read and the reconcile run together; the wallet is re-read
    // only if the reconcile actually credited something.
    const readWallet = async () => {
      try {
        return await getWalletService(req.userId);
      } catch (_) {
        try {
          return await createWalletService(req.userId, req.userRole || 'customer');
        } catch (createErr) {
          // Lost a create race with the reconcile's credit path — it exists now.
          return await getWalletService(req.userId).catch(() => { throw createErr; });
        }
      }
    };
    const [initial, reconciled] = await Promise.all([readWallet(), lazyReconcile(req.userId)]);
    let wallet = initial;
    if (reconciled && reconciled.credited > 0) {
      wallet = await getWalletService(req.userId);
    }
    res.json({ data: wallet });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
};

export const getWallet = async (req, res) => {
  try {
    const { userId } = req.params;
    if (parseInt(userId) !== req.userId) return res.status(403).json({ error: 'Forbidden' });
    let wallet;
    try {
      wallet = await getWalletService(Number(userId));
    } catch (err) {
      // Auto-provision a wallet on first read so the client never 404s
      wallet = await createWalletService(Number(userId), req.userRole || 'customer');
    }
    res.json({ data: wallet });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
};

export const getMyWalletTransactions = async (req, res) => {
  try {
    await lazyReconcile(req.userId);
    const limit = parseLimit(req.query?.limit, TRANSACTIONS_DEFAULT_LIMIT, TRANSACTIONS_MAX_LIMIT);
    const cursor = parseCursor(req.query?.cursor);
    const { items, meta } = await getWalletTransactionsPageService(req.userId, { limit, cursor });
    res.json({ data: items, meta });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
};

export const getWalletTransactions = async (req, res) => {
  try {
    const { userId } = req.params;
    if (parseInt(userId) !== req.userId) return res.status(403).json({ error: 'Forbidden' });
    const limit = parseLimit(req.query?.limit, TRANSACTIONS_DEFAULT_LIMIT, TRANSACTIONS_MAX_LIMIT);
    const cursor = parseCursor(req.query?.cursor);
    const { items, meta } = await getWalletTransactionsPageService(Number(userId), { limit, cursor });
    res.json({ data: items, meta });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
};

export const creditWallet = async (req, res) => {
  try {
    const { userId } = req.params;
    const { amount, description, idempotencyKey, userType, gymId } = req.body;
    // Referral credits have their own endpoint (POST /internal/referrals/
    // credit) because they must enforce the monthly cap and write the
    // `bonus` type atomically across both sides. Only that endpoint may write
    // referral-keyed credits — a caller that tries here is misusing the
    // generic credit API (and would bypass the cap).
    if (typeof idempotencyKey === 'string' && idempotencyKey.startsWith(REFERRAL_CREDIT_KEY_PREFIX)) {
      return res.status(400).json({ error: 'Referral credits must go through /internal/referrals/credit' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive finite number' });
    }
    const result = await creditWalletService(Number(userId), amount, description, idempotencyKey, userType || 'customer', gymId ?? null);
    res.json({ data: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

export const debitWallet = async (req, res) => {
  try {
    const { userId } = req.params;
    const { amount, description, idempotencyKey, gymId, allowNegative } = req.body;
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive finite number' });
    }
    const result = await debitWalletService(
      Number(userId), amount, description, idempotencyKey, gymId ?? null, { allowNegative: allowNegative === true },
    );
    res.json({ data: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Internal (requireInternal): lets a caller check whether a previous
// credit/debit call it made under a given idempotency key actually landed —
// used by booking-service to reconcile a booking stuck in `pending` after a
// crash between reserving the slot and confirming payment.
export const getTransactionByKeyInternal = async (req, res) => {
  try {
    const transaction = await getTransactionByIdempotencyKeyService(req.params.key);
    res.json({ data: transaction });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: err.message || 'Server error' });
  }
};

export const listPartnerBalances = async (req, res) => {
  try {
    const wallets = await getPartnerBalancesService();
    res.json({ data: wallets });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

export const listPayoutHistory = async (req, res) => {
  try {
    const payouts = await getPayoutHistoryService();
    res.json({ data: payouts });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

export const getSubscriptionSummaryByGym = async (req, res) => {
  try {
    const summary = await getSubscriptionSummaryByGymService();
    res.json({ data: summary });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Gobhi-only: individual subscription rows for one gym (attendance-SaaS
// member roster — auth-service's listAttendanceSaasMembers is the sibling
// "who's linked" half, this is the "what have they paid" half; the admin
// portal joins them client-side by customerId, same join-in-the-frontend
// convention as its existing /attendance page).
export const getSubscriptionsForGym = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    const subscriptions = await getSubscriptionsForGymService(gymId);
    res.json({ data: subscriptions });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Partner-facing equivalent of getSubscriptionsForGym above — the "what
// have they paid" half of the member roster, ownership-checked instead of
// gobhi-only (attendance-SaaS gap-analysis finding: this existed in code but
// never reached the partner). Admin joins this with auth-service's roster
// client-side by customerId; the partner-web/app screen does the same join.
export const getSubscriptionsForGymForPartner = async (req, res) => {
  try {
    const gymId = parseInt(req.params.gymId);
    await assertPartnerOwnsGym(gymId, req.userId);
    // attendance-SaaS rows only — the partner roster is that wedge, and a
    // linked member's marketplace purchases must not inflate their "lifetime
    // spend" on the Members page.
    const subscriptions = await getSubscriptionsForGymService(gymId, { onlyAttendanceSaas: true });
    res.json({ data: subscriptions });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const getCustomerIdsWithPurchasedSubscription = async (req, res) => {
  try {
    const customerIds = Array.isArray(req.body?.customerIds)
      ? req.body.customerIds.map(Number).filter(Number.isFinite)
      : [];
    if (!customerIds.length) return res.json({ data: [] });
    const active = await getCustomerIdsWithPurchasedSubscriptionService(customerIds);
    res.json({ data: active });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

export const payoutPartner = async (req, res) => {
  try {
    const { userId } = req.params;
    const { amount, description, idempotencyKey } = req.body;
    if (idempotencyKey != null &&
        (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128)) {
      return res.status(400).json({ error: 'idempotencyKey must be a string of 1-128 characters' });
    }
    const result = await payoutWalletService(Number(userId), amount, description, idempotencyKey ?? null);
    track('partner_payout_recorded', Number(userId), { amount: result.transaction.amount });
    res.json({ data: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Internal (requireInternal): booking-service calls this instead of
// crediting the wallet, for a subscription-linked, isAttendanceSaas booking.
export const recordPendingBankSettlement = async (req, res) => {
  try {
    const { partnerId, gymId, bookingId, subscriptionId, entitlementId, addonBalanceId, amount } = req.body;
    const settlement = await recordPendingBankSettlementService({
      partnerId: Number(partnerId), gymId: Number(gymId),
      bookingId: Number(bookingId),
      subscriptionId: subscriptionId == null ? null : Number(subscriptionId),
      entitlementId: entitlementId == null ? null : Number(entitlementId),
      addonBalanceId: addonBalanceId == null ? null : Number(addonBalanceId),
      amount: Number(amount),
    });
    res.json({ data: settlement });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const reverseNetworkBankSettlement = async (req, res) => {
  try {
    const result = await reverseNetworkBankSettlementService(Number(req.body?.bookingId));
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Gobhi-only: every partner's pending attendance-SaaS bank-settlement total.
export const getPendingBankSettlements = async (req, res) => {
  try {
    const rows = await getPendingBankSettlementsService();
    res.json({ data: rows });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Gobhi-only: admin has done the actual bank transfer outside the app —
// marks this partner's (optionally one gym's) pending rows settled.
export const settleBankSettlements = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const { gymId } = req.body;
    const result = await settleBankSettlementsService(Number(partnerId), gymId ? Number(gymId) : undefined);
    track('partner_bank_settlement_recorded', Number(partnerId), { settled_count: result.settledCount, gym_id: gymId ?? null });
    res.json({ data: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Partner-facing: their own pending total + settlement history.
export const getMyBankSettlements = async (req, res) => {
  try {
    const gymId = req.query.gymId ? Number(req.query.gymId) : undefined;
    const result = await getMyBankSettlementsService(req.userId, gymId);
    res.json({ data: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Gobhi/partner: compute (not apply) the open attendance-SaaS bill for one
// gym and month — how many users joined that month x the per-user flat fee.
// Read-only; the apply endpoint below is what actually debits the wallet.
export const getAttendanceSaasBill = async (req, res) => {
  try {
    const gymId = Number(req.params.gymId);
    const { month } = req.query;
    if (!Number.isFinite(gymId) || !/^\d{4}-\d{2}$/.test(month || '')) {
      return res.status(400).json({ error: 'gymId and month (YYYY-MM) are required' });
    }
    const bill = await computeAttendanceSaasBillService(gymId, String(month));
    res.json({ data: bill });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json({ error: err.error || err.message || 'Server error' });
  }
};

// Gobhi-only batch: compute the open bill for every requested gym at once —
// backs the admin /attendance-saas per-gym bill column.
export const getAttendanceSaasBills = async (req, res) => {
  try {
    const gymIds = Array.isArray(req.body?.gymIds) ? req.body.gymIds.map(Number).filter(Number.isFinite) : [];
    const { month } = req.body || {};
    if (!/^\d{4}-\d{2}$/.test(month || '')) {
      return res.status(400).json({ error: 'month (YYYY-MM) is required' });
    }
    const bills = await computeAttendanceSaasBillsService(gymIds, String(month));
    res.json({ data: bills });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json({ error: err.error || err.message || 'Server error' });
  }
};

// Gobhi-only: apply the (gym, month) bill — debit the partner wallet by
// usersJoined x flatFee, negative-allowed + idempotent per (gym, month).
export const applyAttendanceSaasBill = async (req, res) => {
  try {
    const gymId = Number(req.params.gymId);
    const { month } = req.body;
    if (!Number.isFinite(gymId) || !/^\d{4}-\d{2}$/.test(month || '')) {
      return res.status(400).json({ error: 'gymId and month (YYYY-MM) are required' });
    }
    const result = await applyAttendanceSaasBillService(gymId, String(month));
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json({ error: err.error || err.message || 'Server error' });
  }
};

// Partner-facing: compute the open bill for one of the partner's OWN gyms
// (ownership-checked), for the partner-web wallet dues surface.
export const getMyAttendanceSaasBill = async (req, res) => {
  try {
    const gymId = Number(req.params.gymId);
    const { month } = req.query;
    if (!Number.isFinite(gymId) || !/^\d{4}-\d{2}$/.test(month || '')) {
      return res.status(400).json({ error: 'gymId and month (YYYY-MM) are required' });
    }
    await assertPartnerOwnsGym(gymId, req.userId);
    const bill = await computeAttendanceSaasBillService(gymId, String(month));
    res.json({ data: bill });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json({ error: err.error || err.message || 'Server error' });
  }
};

export const createTopUpOrder = async (req, res) => {
  try {
    // Only customers hold top-up wallets — same gate as verifyAndCreditWallet
    // below (and therefore the webhook, which can only settle orders created
    // here). Partner wallets are credited only from the platform's share of
    // completed bookings/subscriptions (dispersal via payoutPartner); gobhi/
    // trainer accounts get wallet features via admin internal paths. The old
    // check blocked only `partner`, letting a gobhi/trainer account create and
    // pay an order that /verify then 403'd — while the webhook credited it
    // anyway, contradicting the customer-only invariant.
    if (req.userRole !== 'customer') {
      return res.status(403).json({ error: 'Only customer wallets can be topped up.' });
    }
    const { amount } = req.body;
    const userId = req.userId; // from JWT middleware

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    const topupConfig = await getWalletTopupConfigCached();
    const isPreset = topupConfig.presets.includes(amount);
    const isValidCustom =
      topupConfig.allowCustomAmount &&
      Number.isInteger(amount) &&
      topupConfig.minCustomAmount != null &&
      topupConfig.maxCustomAmount != null &&
      amount >= topupConfig.minCustomAmount &&
      amount <= topupConfig.maxCustomAmount;

    if (!isPreset && !isValidCustom) {
      const parts = [];
      if (topupConfig.presets.length) parts.push(`one of: ₹${topupConfig.presets.join(', ₹')}`);
      if (topupConfig.allowCustomAmount) parts.push(`a whole-rupee amount between ₹${topupConfig.minCustomAmount} and ₹${topupConfig.maxCustomAmount}`);
      return res.status(400).json({ error: `Amount must be ${parts.join(', or ')}` });
    }

    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_SECRET
    });

    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100), // Convert to paise
      currency: 'INR',
      notes: { userId }
    });

    // Store order in DB
    await createRazorpayOrderService(userId, order.id, amount);
    clearReconcileThrottle(userId);

    track('wallet_topup_order_created', userId, { amount, order_id: order.id });

    res.status(201).json({
      data: {
        id: order.id,
        orderId: order.id,
        amount,
        currency: 'INR',
        keyId: process.env.RAZORPAY_KEY_ID
      }
    });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: err.error?.description || err.message || 'Server error' });
  }
};

export const verifyAndCreditWallet = async (req, res) => {
  try {
    // Defense-in-depth alongside the same guard in createTopUpOrder — a
// Only customers hold top-up wallets. Gobhi accounts get wallet-service
    // features surfaced to them via the admin portal's internal paths, and
    // partner balances accrue only from completed bookings — refusing any
    // role other than customer here keeps a forged JWT (or a gobhi/trainer
    // token pasted from another app) from silently crediting a wallet.
    if (req.userRole !== 'customer') {
      return res.status(403).json({ error: 'Only customer wallets can be topped up.' });
    }
    const { orderId, razorpayPaymentId, razorpaySignature } = req.body;
    const userId = req.userId;

    // Verify signature
    const hmac = crypto.createHmac('sha256', process.env.RAZORPAY_SECRET);
    hmac.update(orderId + '|' + razorpayPaymentId);
    const hash = hmac.digest('hex');

    if (!safeEqualHex(hash, razorpaySignature)) {
      return res.status(400).json({ error: 'Invalid signature' });
    }

    const order = await getRazorpayOrderService(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // An order created for one user must not be settleable by a different
    // user — the signature above only proves the {order, payment} pair is
    // genuine Razorpay data, not that the caller owns it. Without this check,
    // anyone holding a leaked orderId+paymentId+signature triplet could credit
    // their own wallet at another customer's expense.
    if (order.purpose !== 'topup') return res.status(400).json({ error: 'Use guided coaching verification for this order' });
    if (order.userId !== userId) {
      return res.status(403).json({ error: 'Order does not belong to this account' });
    }
    clearReconcileThrottle(userId);

    // Captured before claiming, so a capture that fails leaves the order
    // PENDING for the webhook or the reconciler rather than stuck PROCESSING.
    // The signature proves the payment is real, not that the money is held.
    if (!(await ensurePaymentCapturedService(razorpayPaymentId, order))) {
      return res.status(409).json({
        error: "Your payment hasn't completed yet. If money left your account it will be added to your wallet automatically.",
        code: 'PAYMENT_NOT_CAPTURED',
      });
    }

    // Atomically claim the order so a concurrent webhook delivery for the
    // same order can't also credit it.
    const claimed = await claimRazorpayOrderService(orderId, { allowFailed: true });
    if (!claimed) {
      // Lost the race — most likely the webhook already credited this order.
      // If so, the top-up did succeed, so tell the client that instead of
      // surfacing an "already processed" error for money that did land.
      const latest = await getRazorpayOrderService(orderId);
      if (latest?.status === 'SUCCESS') {
        const wallet = await getWalletService(userId);
        return res.json({
          data: { success: true, balance: wallet.balance, transactionId: orderId }
        });
      }
      return res.status(400).json({ error: 'Order already processed' });
    }

    // Credit wallet (top-up) — idempotent on a per-order key, so a webhook
    // redelivery or a reconcile sweep that also sees "payment succeeded" can
    // never apply the same top-up twice.
    const result = await creditWalletService(userId, order.amount, `Top-up via Razorpay - Order: ${orderId}`, `razorpay-topup:${orderId}`);

    // Update order status
    await updateRazorpayOrderStatusService(orderId, 'SUCCESS', razorpayPaymentId);
    clearReconcileThrottle(userId);

    track('wallet_topup_succeeded', userId, { amount: order.amount, order_id: orderId });

    res.json({
      data: {
        success: true,
        balance: result.balance,
        transactionId: orderId
      }
    });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: err.message });
  }
};

const VALID_PLAN_TYPES = ['weekly', 'monthly', 'quarterly', 'sixMonthly', 'yearly'];

export const purchaseSubscriptionWithWalletHandler = async (req, res) => {
  try {
    const { gymId, planType, coinCatalogItemKey } = req.body;
    const userId = req.userId;

    if (!gymId || !VALID_PLAN_TYPES.includes(planType)) {
      return res.status(400).json({ error: 'gymId and a valid planType are required' });
    }

    const subscription = await purchaseSubscriptionWithWallet(userId, Number(gymId), planType, { coinCatalogItemKey });
    // linked_gym_id (attendance-SaaS funnel): non-null only when the buyer's
    // OWN linked gym matches the one they're subscribing to — that's the
    // actual funnel step ("a gym-linked signup converted into a paid
    // registration"), not just "a linked user bought any subscription
    // anywhere." A buyer with no linkedGymId, or one buying at a different
    // gym than they're linked to, still shows up as a plain marketplace sale.
    const buyerLinkedGymId = await getUserLinkedGymId(userId);
    track('subscription_purchased_wallet', userId, {
      amount: subscription.price,
      gym_id: gymId,
      plan_type: planType,
      city: await getGymCity(Number(gymId)),
      linked_gym_id: buyerLinkedGymId === Number(gymId) ? buyerLinkedGymId : null,
      coin_discount_amount: subscription.coinDiscountAmount ?? undefined,
      coin_discount_coins: subscription.coinDiscountCoins ?? undefined,
    });
    res.status(201).json({ data: { subscription } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({
      error: err.error || err.message || 'Server error',
      code: err.code,
      price: err.price,
    });
  }
};

// Internal (requireInternal): booking-service checks this at booking-creation
// time to decide whether to skip the per-session wallet debit. Falls back to
// a gift-eligible lapsed subscription (see getGiftEligibleLapsedSubscription)
// when there's no in-window one, so a customer's unused make-up visits stay
// bookable after their plan's endDate — `viaGiftDay` tells booking-service
// whether to call redeem-gift-day after creating the booking.
export const getActiveSubscriptionInternal = async (req, res) => {
  try {
    const customerId = parseInt(req.query.customerId);
    const gymId = parseInt(req.query.gymId);
    // The booked day, so coverage is judged for the session rather than today.
    let subscription = await getActiveSubscriptionService(customerId, gymId, { onDate: req.query.date });
    let viaGiftDay = false;
    if (!subscription) {
      subscription = await getGiftEligibleLapsedSubscription(customerId, gymId);
      viaGiftDay = !!subscription;
    }
    res.json({ data: { active: !!subscription, subscription, viaGiftDay } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal (requireInternal): booking-service calls this right after
// creating a booking against a gift-eligible lapsed subscription.
export const redeemGiftDayInternal = async (req, res) => {
  try {
    await redeemGiftDayService(parseInt(req.params.id));
    res.json({ data: { ok: true } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal (requireInternal): periodic sweep trigger (see deploy notes for
// how this gets invoked on a schedule) — finds every lapsed-but-not-yet-
// processed subscription and runs the gift-day/attendance-bonus close-out
// on each, so the "gift ready" push fires close to when the plan lapses
// rather than waiting for the customer to next open the app.
export const processLapsedSubscriptionsInternal = async (req, res) => {
  try {
    const result = await processLapsedSubscriptionsService();
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal (requireInternal): manual/periodic trigger for Razorpay top-up
// reconciliation — the same logic the in-process timer and the lazy
// on-wallet-read path already run, exposed so a Cloud Scheduler job (or a
// one-off curl) can force a sweep of all stale PENDING orders at once.
export const reconcilePendingRazorpayOrdersInternal = async (req, res) => {
  try {
    const userId = req.body?.userId ? Number(req.body.userId) : undefined;
    const result = await reconcilePendingRazorpayOrdersService(userId ? { userId } : {});
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Internal (requireInternal): the single entry point for referral payouts.
// booking-service calls this on a friend's first completed booking;
// health-service calls it on the friend's 3rd showed-up day (behind the
// referralHomeTrigger flag). The caller owns the trigger decision and passes
// the referrer it already looked up — this endpoint owns the cap, the
// `bonus` type, and the atomic two-sided write.
export const creditReferral = async (req, res) => {
  try {
    const { referrerId, friendId, trigger } = req.body || {};
    const result = await creditReferralService({ referrerId, friendId, trigger });
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json({ error: err.error || err.message || 'Referral credit failed' });
  }
};

// Internal (requireInternal): periodic sweep that repairs half-paid referral
// pairs (a crash between the old two-credit sequence could leave one side
// credited and the other not). Runs from .github/workflows/referral-
// reconcile.yml; safe to call ad hoc.
export const reconcileReferralsInternal = async (req, res) => {
  try {
    const result = await reconcileReferralPayoutsService();
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Admin (requireRole('gobhi')): powers the admin portal's "Gift & Bonus
// Payouts" analytics tab.
export const getGiftBonusPayoutsAnalytics = async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : 30;
    const result = await getGiftBonusPayoutsAnalyticsService(days);
    res.json({ data: result });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

// Customer + gobhi: powers the website/app top-up UI and the admin portal's
// Settings page prefill.
export const getWalletTopupConfigHandler = async (req, res) => {
  try {
    // gobhi (admin Settings prefill) reads fresh so its updatedAt is a valid
    // optimistic-concurrency token; customers keep the 30s cache.
    const config = await getWalletTopupConfigCached({ fresh: req.userRole === 'gobhi' });
    res.json({ data: config });
  } catch (err) {
    recordRequestError(err);
    res.status(500).json({ error: err.message || 'Server error' });
  }
};

// Admin (requireRole('gobhi')): edits presets/allowCustomAmount/min/max —
// see phool-gobhi-admin's Settings page, "Wallet top-up amounts" section.
export const updateWalletTopupConfigHandler = async (req, res) => {
  try {
    const { presets, allowCustomAmount, minCustomAmount, maxCustomAmount, expectedUpdatedAt } = req.body;
    const config = await updateWalletTopupConfig({ presets, allowCustomAmount, minCustomAmount, maxCustomAmount, expectedUpdatedAt }, req.userId);
    track('wallet_topup_config_updated', req.userId, {
      preset_count: config.presets.length,
      allow_custom_amount: config.allowCustomAmount,
    });
    res.json({ data: config });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 400).json(errorBody(err));
  }
};

export const getMySubscriptions = async (req, res) => {
  try {
    const gymId = req.query.gymId ? parseInt(req.query.gymId) : undefined;
    const subscriptions = await getMySubscriptionsService(req.userId, gymId);
    res.json({ data: subscriptions });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const ackGiftReveal = async (req, res) => {
  try {
    await ackGiftRevealService(parseInt(req.params.id), req.userId);
    res.json({ data: { ok: true } });
  } catch (err) {
    recordRequestError(err);
    res.status(err.status || 500).json({ error: err.error || err.message || 'Server error' });
  }
};

export const handleRazorpayWebhook = async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers['x-razorpay-signature'];

    // Verify webhook signature against the exact raw bytes Razorpay signed —
    // not a JSON.stringify of the parsed body, which can differ byte-for-byte
    // and would make every real webhook delivery fail signature checks.
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(req.rawBody);
    const hash = hmac.digest('hex');

    if (!safeEqualHex(hash, signature)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const event = req.body.event;

    // Both events mean the charge succeeded and the money is in — cards and
    // netbanking fire payment.authorized first (and again on capture), while
    // UPI and some wallets only ever fire payment.captured. Same payload
    // shape, same credit. Without the captured branch, a UPI top-up where the
    // customer closes the app before the client-side /verify path runs would
    // never be credited.
    if (event === 'payment.authorized' || event === 'payment.captured') {
      const { id: paymentId, order_id: orderId } = req.body.payload.payment.entity;
      const order = await getRazorpayOrderService(orderId);
      if (!order || order.purpose === 'coaching') {
        if (await settleCoachingPayment(orderId, paymentId)) return res.status(200).json({ received: true });
        if (order?.purpose === 'coaching') throw new Error('Coaching order has not been migrated for reconciliation');
      }
      if (order) clearReconcileThrottle(order.userId);

      // Razorpay orders are only ever created for wallet top-ups now —
      // subscriptions are paid out of wallet balance (see
      // purchaseSubscriptionWithWallet), never a direct Razorpay charge, so
      // there's no `purpose === 'subscription'` case to branch on here
      // anymore.
      // Credited only once captured (capturing an authorized payment here if
      // the account does not auto-capture). Not captured yet => nothing to do;
      // a later event or the reconciler settles it. A Razorpay error throws to
      // the 500 below so Razorpay redelivers.
      if (order && (await ensurePaymentCapturedService(paymentId, order))) {
        const claimed = await claimRazorpayOrderService(orderId, { allowFailed: true });
        if (claimed) {
          // Per-order idempotency key: if a redelivery or a reconcile sweep
          // races this (or this request dies right after crediting and the
          // catch below returns a 500 that makes Razorpay redeliver), the
          // credit is still applied exactly once.
          await creditWalletService(order.userId, order.amount, `Top-up via Razorpay - Order: ${orderId}`, `razorpay-topup:${orderId}`);
          await updateRazorpayOrderStatusService(orderId, 'SUCCESS', paymentId);
          clearReconcileThrottle(order.userId);
          track('wallet_topup_succeeded', order.userId, { amount: order.amount, order_id: orderId, via: 'webhook' });
        }
      }
    } else if (event === 'payment.failed') {
      const { order_id: orderId } = req.body.payload.payment.entity;
      const order = await getRazorpayOrderService(orderId);
      if (!order || order.purpose === 'coaching') await markCoachingPaymentFailed(orderId);

      if (order) {
        const claimed = await claimRazorpayOrderService(orderId);
        if (claimed) {
          await updateRazorpayOrderStatusService(orderId, 'FAILED', null);
          track('wallet_topup_failed', order.userId, { amount: order.amount, order_id: orderId });
        }
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    recordRequestError(err);
    // A 200 here used to swallow every failure so Razorpay wouldn't retry.
    // That turned a transient DB/network error into money permanently in
    // limbo: Razorpay collected it, the customer never got credited, and no
    // redelivery would ever come. Return 500 instead and let Razorpay retry
    // — the per-order idempotent credit makes redelivery safe against
    // double-crediting.
    res.status(500).json({ received: false, error: 'Webhook processing failed' });
  }
};

// ---- DPDPA access right (s.11) -------------------------------------------
// Internal only: auth-service authenticates the user and fans out to every
// service that holds their data, then assembles one document. Never exposed
// at the gateway, so there is no path where a userId in a URL could let one
// person read another's financial history.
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
