import { recordRequestError } from '../utils/logger.js';
import {
  hasNutritionConsentService,
  hasMedicalRecordsConsentService,
  hasPhotoConsentService,
  getNutritionConsentService,
  getMedicalRecordsConsentService,
  getPhotoConsentService,
  NUTRITION_SCOPE,
  MEDICAL_RECORDS_SCOPE,
  PHOTO_SCOPE,
} from '../services/ledger/ledgerConsentService.js';

/// Gates the routes that read or write ledger data behind a specific consent
/// scope. Separate from the feature flag, and for the same reason
/// requireCycleConsent.js is: the flag answers "does this exist", the scope
/// answers "has this person agreed to it". A CONSENT_REQUIRED is something the
/// app can turn into an opt-in prompt; a FEATURE_DISABLED is not.
///
/// Three scopes, three gates, and they are never interchangeable. Nutrition,
/// medical records and photographs are consented separately on purpose - see
/// the header of ledgerConsentService.js for why bundling them produces a
/// consent screen people click through without reading. The photo gate is the
/// one that carries the most weight: it is what stops a plate reaching Google
/// or Groq from someone who only ever agreed to keep a written diary.

function check(hasConsent, readScope, scope) {
  return async (req, res, next) => {
    try {
      if (await hasConsent(req.userId)) return next();

      // The scope check above can fail for two quite different reasons, and they
      // need different messages. "You have never agreed to this" is an opt-in
      // prompt. "You agreed, but the wording has changed since" is a review
      // prompt for something the person already turned on. Collapsing them into
      // one CONSENT_REQUIRED tells someone who deliberately enabled medical
      // records that they never did, and invites them to press a button that is
      // already on.
      const state = await readScope(req.userId);
      if (state.granted) {
        return res.status(403).json({
          error:
            'The wording for this has been updated. Please review it to continue.',
          code: 'LEDGER_POLICY_VERSION_MISMATCH',
          currentVersion: state.currentVersion,
        });
      }

      return res.status(403).json({
        error: 'This is off for your account.',
        code: 'CONSENT_REQUIRED',
      });
    } catch (err) {
      recordRequestError(err);
      // Fails CLOSED. A consent lookup that throws must not become an open door
      // to reading someone's food log or prescriptions. 503 rather than 403,
      // because "you have not consented" is a statement about the person, and
      // saying that when the real problem is our database is a lie the app
      // would render as a consent prompt.
      return res.status(503).json({
        error: 'Could not verify your consent. Please try again.',
        code: 'CONSENT_CHECK_FAILED',
      });
    }
  };
}

// Each gate gets the matching reader so it can tell "never agreed" from
// "agreed to wording that has since been revised".
export const requireNutritionConsent = check(
  hasNutritionConsentService,
  getNutritionConsentService,
  NUTRITION_SCOPE,
);
export const requireMedicalRecordsConsent = check(
  hasMedicalRecordsConsentService,
  getMedicalRecordsConsentService,
  MEDICAL_RECORDS_SCOPE,
);
export const requirePhotoConsent = check(
  hasPhotoConsentService,
  getPhotoConsentService,
  PHOTO_SCOPE,
);

/// GET on the consent status endpoints themselves must NOT be gated by these -
/// you cannot ask someone whether they consented only once they have. The
/// scope names are exported for the controller to echo back, so the client
/// renders the same string it gates on rather than a second copy of it that
/// can drift.
export const LEDGER_SCOPES = {
  [NUTRITION_SCOPE]: requireNutritionConsent,
  [MEDICAL_RECORDS_SCOPE]: requireMedicalRecordsConsent,
  [PHOTO_SCOPE]: requirePhotoConsent,
};
