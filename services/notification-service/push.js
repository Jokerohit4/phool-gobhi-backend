import { initializeApp, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { sendWithTelemetry } from './utils/pushTelemetry.js';

let messaging;

export function pushMessage({ id, campaign_id, config }, userId, token) {
  const { title, subtitle, imageUrl, deepLink } = config;
  return {
    token,
    notification: { title, body: subtitle },
    data: {
      type: 'notification_campaign', title, subtitle, deepLink,
      imageUrl, campaignId: campaign_id, notificationId: id, recipientId: String(userId),
    },
    android: {
      priority: 'high', ttl: 3600000,
      ...(imageUrl && { notification: { imageUrl } }),
    },
    apns: {
      headers: { 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600) },
      payload: { aps: { sound: 'default', ...(imageUrl && { mutableContent: true }) } },
    },
  };
}

function messagingClient() {
  return messaging ??= getMessaging(initializeApp({
    credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)),
  }, 'notification-campaigns'));
}

export async function sendPush(run, userId, token) {
  return sendWithTelemetry((message) => messagingClient().send(message), pushMessage(run, userId, token), {
    recipientId: userId, recipientRole: 'customer', pushType: 'campaign', campaignId: run.campaign_id, service: 'notification-service',
  });
}

export function healthNudgeMessage({ title, body, nudge, route }, userId, token) {
  const firstAction = nudge === 'first_action_return';
  const ttlSeconds = 3 * 60 * 60;
  return {
    token,
    notification: { title, body },
    data: { type: 'health_nudge', nudge, route, recipientId: String(userId) },
    ...(firstAction && {
      android: { ttl: ttlSeconds * 1000 },
      apns: { headers: { 'apns-expiration': String(Math.floor(Date.now() / 1000) + ttlSeconds) } },
    }),
  };
}

const DEAD_TOKEN_CODES = [
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
];

/** FCM refused the token itself, so the push reached nobody. */
export const isDeadToken = (error) => DEAD_TOKEN_CODES.includes(error?.code);

export function sendHealthNudge(nudge, userId, token) {
  return sendWithTelemetry(
    (message) => messagingClient().send(message),
    healthNudgeMessage(nudge, userId, token),
    { recipientId: userId, recipientRole: 'customer',
      pushType: nudge.nudge === 'first_action_return' ? 'nudge:first_action_return' : 'health_nudge',
      service: 'notification-service' },
  );
}
