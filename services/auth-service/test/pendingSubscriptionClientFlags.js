// WP10 ships the registry before the customer app adds these fields.
// A field that has landed in the app is subject to the normal parity checks.
export const pendingSubscriptionClientFlags = new Set([
  'subscriptionOffersEnabled',
  'subscriptionMedicalEnabled',
  'subscriptionWellnessEnabled',
  'modelTrainingConsentEnabled',
  'firstLogPromptEnabled',
  'planCoveredBookingEnabled',
  'coachingSessionConfirmEnabled',
]);

// Declared server-side before the customer app reads them. Kept apart from the
// WP10 set above because that set's test pins deps to [] / the offers switch.
// Empty: glucoseSyncEnabled has landed in the app.
export const pendingOtherClientFlags = new Set([]);

export function isPendingSubscriptionClientFlag(clientKey, dart) {
  return (pendingSubscriptionClientFlags.has(clientKey) || pendingOtherClientFlags.has(clientKey)) &&
    !new RegExp(`\\b${clientKey}\\b`).test(dart);
}
