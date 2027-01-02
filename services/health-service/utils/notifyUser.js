import { googleIdTokenHeader } from './googleIdToken.js';
import admin from 'firebase-admin';
import { sendWithTelemetry } from './pushTelemetry.js';

import { fetchUserProfileInternal } from './fetchUserProfile.js';

let initialized = false;

function initAdmin() {
  if (initialized) return true;
  if (admin.apps.length) {
    initialized = true;
    return true;
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return false;
  try {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
    initialized = true;
    return true;
  } catch (err) {
    console.error('[FCM] Admin init failed:', err.message);
    return false;
  }
}

// FCM refused the token itself, so the push reached nobody.
const DEAD_TOKEN_CODES = [
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
];

// Best-effort push, same shape as booking-service's notifyCustomer. Reuses
// fetchUserProfileInternal for the token rather than adding a second call
// path to auth-service.
//
// The payload carries routing keys only - a nudge tells someone to open a
// screen, and a notification is rendered by the OS on a lock screen, so no
// weight, no gym, no session detail goes into it (PRD S10.2 "no PII in FCM
// payloads").
//
// Returns 'sent', 'not_sent' when it is certain nothing reached the person, or
// 'unknown' when a push may have gone out (a timeout, a server error). Callers
// may try again only after 'not_sent'.
export async function notifyUser(userId, { title, body, data = {} }) {
  let attempted = false;
  try {
    const notificationUrl = process.env.NOTIFICATION_SERVICE_URL?.replace(/\/$/, '');
    if (notificationUrl && data.type === 'health_nudge') {
      const identity = await googleIdTokenHeader(notificationUrl);
      attempted = true;
      const response = await fetch(notificationUrl + '/internal/health-nudges/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': (process.env.INTERNAL_API_KEY || '').trim(),
          ...identity,
        },
        body: JSON.stringify({ userId, title, body, nudge: data.nudge, route: data.route }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('Notification delivery returned ' + response.status);
      const { sent } = await response.json();
      return sent === true ? 'sent' : sent === false ? 'not_sent' : 'unknown';
    }
    if (!initAdmin()) return 'not_sent';

    const profile = await fetchUserProfileInternal(userId);
    const fcmToken = profile?.fcmToken;
    if (!fcmToken) return 'not_sent';

    attempted = true;
    await sendWithTelemetry((message) => admin.messaging().send(message), {
      token: fcmToken,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
    }, { recipientId: userId, recipientRole: 'customer', service: 'health-service' });
    return 'sent';
  } catch (err) {
    console.error('[FCM] notifyUser failed for', userId, err.message);
    return attempted && !DEAD_TOKEN_CODES.includes(err.code) ? 'unknown' : 'not_sent';
  }
}
