import exploreRoutes from '../exploration/routes.js';
import { Router } from 'express';
import { registerPushToken, unregisterPushToken } from '../controllers/pushTokenController.js';
const router = Router();
import { signup, login, deleteUser, exportMyData, refreshToken, logout, sendOtp, verifyOtp, verifyFirebaseToken, googleSignIn, getOtpConfig, getOtpConfigAdmin, updateOtpConfigAdmin, listOtpSkipAllowlist, addOtpSkipAllowlist, removeOtpSkipAllowlist, getAppConfig, getAppConfigAdmin, updateAppConfigAdmin, listAppConfigHistory, getFeatureFlagRegistry, getLaunchStatus, getLaunchGateAdmin, updateLaunchGateAdmin, getProfileCompletionBonusAdmin, updateProfileCompletionBonusAdmin, getMe, updateMe, getUserInternal, getUserByPhoneInternal, getUsersBatchInternal, runAttendanceSaasReengagementSweep, countGymJoinedUsersByMonthInternal, listAttendanceSaasMembers, listGymMembersForPartner, getBankAccount, updateBankAccount, getBankAccountAdmin, updateLeaderboardOptIn, listStaff, createStaff, updateStaffStatus, getAccountCohortsInternal, listUsersByCohort, setAccountCohort, setAccountCohortBulk, createTrainer, listTrainers, updateTrainerStatus } from '../controllers/authController.js';
import { checkContact, listContacts, addContact, removeContact } from '../controllers/pitchAccessController.js';
import { submitContact, listContact, updateContactRead } from '../controllers/contactController.js';
import { postDeferredLink, claimDeferredLinkRoute } from '../controllers/deferredLinkController.js';
import {
  listPublicJobOpenings,
  listAdminJobOpenings,
  addJobOpening,
  updateJobOpeningStatus,
  removeJobOpening,
} from '../controllers/jobOpeningController.js';
import {
  submitApplication,
  listApplications,
  updateApplicationRead,
} from '../controllers/jobApplicationController.js';
import {
  listPublicPlatformReviews,
  listAdminPlatformReviews,
  submitPlatformReview,
  updatePlatformReviewApproval,
  removePlatformReview,
} from '../controllers/platformReviewController.js';
import verifyToken from '../middleware/verifyToken.js';
import requireInternal from '../middleware/requireInternal.js';
import { getNotificationCustomers } from '../controllers/notificationAudienceController.js';
import { getLifecycleCandidates } from '../controllers/lifecycleAudienceController.js';
import requireInternalOrScheduler from '../middleware/requireInternalOrScheduler.js';
import { runRemindersInternal, runWaterReminderInternal } from '../controllers/waterReminderController.js';
import requireGobhi from '../middleware/requireGobhi.js';
import { deleteAdminUserData } from '../controllers/adminUserDataController.js';
import requireCustomer from '../middleware/requireCustomer.js';
import { uploadResume } from '../utils/gcsResume.js';

router.post('/signup', signup);
router.post('/login', login);
router.post('/refresh-token', refreshToken);
router.post('/logout', logout);
router.delete('/delete', verifyToken, deleteUser);
// The path both mobile apps actually call. The customer app (since 2026-08-15)
// and the partner app both send DELETE /api/auth/account, and this route never
// existed — every in-app "Delete account" got a 404, and the customer app
// then logged the user out as though it had worked. Installed builds can't be
// patched, so the backend answers the path they already use; /delete stays
// for anything that calls it. Same handler, same auth.
router.delete('/account', verifyToken, deleteUser);
// DPDPA access right (s.11) — the read counterpart of /delete above. Fans out
// to every service holding this user's data and returns one document. Add
// ?format=download to get it as a saved file.
router.get('/export', verifyToken, exportMyData);
router.post('/send-otp', sendOtp);
router.post('/verify-otp', verifyOtp);
router.post('/verify-firebase-token', verifyFirebaseToken);
router.post('/google', googleSignIn);
router.get('/otp-config', getOtpConfig);
// Admin portal's raw view/edit of the OTP provider + skip-mode allowlist (Settings page).
router.get('/otp-config/admin', requireGobhi, getOtpConfigAdmin);
router.put('/otp-config/admin', requireGobhi, updateOtpConfigAdmin);
router.get('/otp-config/admin/skip-allowlist', requireGobhi, listOtpSkipAllowlist);
router.post('/otp-config/admin/skip-allowlist', requireGobhi, addOtpSkipAllowlist);
router.delete('/otp-config/admin/skip-allowlist/:id', requireGobhi, removeOtpSkipAllowlist);
// Force/soft-update check — public, called by both apps before login.
router.get('/app-config', getAppConfig);
// Admin portal's raw config view/edit (Settings page)
router.get('/app-config/admin', requireGobhi, getAppConfigAdmin);
router.put('/app-config/admin', requireGobhi, updateAppConfigAdmin);
// The flag registry itself — what the Settings page renders toggles from, so a
// flag added server-side is reachable from the portal without also editing it
// into a hand-maintained list there. Gobhi-only like every other admin route.
router.get('/app-config/registry', requireGobhi, getFeatureFlagRegistry);
// Who switched which flag, when, from what. `?flag=<name>` narrows to one flag.
router.get('/app-config/history', requireGobhi, listAppConfigHistory);
// Public — website launch gate, see getLaunchStatus.
router.get('/launch-status', getLaunchStatus);
// Admin portal's raw view/edit of the launch gate (Settings page).
router.get('/launch-gate/admin', requireGobhi, getLaunchGateAdmin);
router.put('/launch-gate/admin', requireGobhi, updateLaunchGateAdmin);
// Admin portal's view/edit of the one-time profile-completion wallet bonus
// amount (Settings page). Also surfaced to the customer app via the public
// /app-config features block.
router.get('/profile-completion-bonus/admin', requireGobhi, getProfileCompletionBonusAdmin);
router.put('/profile-completion-bonus/admin', requireGobhi, updateProfileCompletionBonusAdmin);
router.get('/me', verifyToken, getMe);
router.patch('/me', verifyToken, updateMe);
// Registered before '/internal/:id' so 'account-cohorts' is never read as an id.
router.get('/internal/account-cohorts', requireInternal, getAccountCohortsInternal);
router.post('/internal/notification-customers', requireInternal, getNotificationCustomers);
// Recent customers + onboarding/token flags for health-service's lifecycle nudges.
router.post('/internal/lifecycle-candidates', requireInternal, getLifecycleCandidates);
router.get('/internal/:id', requireInternal, getUserInternal);
router.get('/internal/by-phone/:phone', requireInternal, getUserByPhoneInternal);
router.post('/internal/users/batch', requireInternal, getUsersBatchInternal);
// Scheduled trigger (see .github/workflows) — nudges gym-linked signups
// with no activity N days after registering.
router.post('/internal/attendance-saas/reengagement-sweep', requireInternal, runAttendanceSaasReengagementSweep);
// Daily water / meal / workout reminders (Cloud Scheduler, OIDC), one call per slot time; each category
// has its own kill switch (WATER_REMINDER_ENABLED, MEAL_REMINDERS_ENABLED, WORKOUT_REMINDERS_ENABLED).
router.post('/internal/reminders/run', requireInternalOrScheduler, runRemindersInternal);
router.post('/internal/water-reminder/run', requireInternalOrScheduler, runWaterReminderInternal);
// Internal: per-gym "users joined this month" counts, the numerator of the
// attendance-SaaS monthly flat-per-user bill (wallet-service computes the
// amount and debits the partner wallet).
router.post('/internal/attendance-saas/joined-counts', requireInternal, countGymJoinedUsersByMonthInternal);
// Gobhi-only: admin's attendance-SaaS member roster for one gym.
router.get('/admin/attendance-saas/members/:gymId', requireGobhi, listAttendanceSaasMembers);
// Partner-facing equivalent (own gym, ownership-checked, no phone) — closes
// the gap-analysis finding that the member roster existed only gobhi-side.
router.get('/gym/:gymId/members', verifyToken, listGymMembersForPartner);
// Partner-only: create/manage this gym's own personal trainers. The trainer
// then logs in through the normal /send-otp + /verify-otp flow above.
router.post('/gym/:gymId/trainers', verifyToken, createTrainer);
router.get('/gym/:gymId/trainers', verifyToken, listTrainers);
router.patch('/gym/:gymId/trainers/:trainerId', verifyToken, updateTrainerStatus);
// Partner self-service bank details, for the attendance-SaaS bank-settlement
// flow (wallet-service's PartnerBankSettlement) — admin needs the full
// details to actually make the manual transfer, hence the admin route too.
router.get('/bank-account', verifyToken, getBankAccount);
router.put('/bank-account', verifyToken, updateBankAccount);
router.get('/admin/bank-account/:userId', requireGobhi, getBankAccountAdmin);
router.post('/fcm-token', verifyToken, registerPushToken);
router.delete('/fcm-token', verifyToken, unregisterPushToken);
// Per-gym attendance leaderboards (booking-service) are on by default; this
// is the profile-side opt-out (no toggle on the board itself).
router.put('/leaderboard-opt-in', verifyToken, updateLeaderboardOptIn);
// Explore uses typed customer-auth errors and keeps rollback history available.
router.use('/explore', exploreRoutes);

// Pitch-deck access allowlist (moved off a hardcoded file in the website repo)
router.post('/pitch-access/check', checkContact);
router.get('/admin/pitch-access', requireGobhi, listContacts);
router.post('/admin/pitch-access', requireGobhi, addContact);
router.delete('/admin/pitch-access/:id', requireGobhi, removeContact);

// Staff (gobhi) account management, driven by the admin portal's Staff page
router.get('/admin/staff', requireGobhi, listStaff);
router.post('/admin/staff', requireGobhi, createStaff);
router.patch('/admin/staff/:id', requireGobhi, updateStaffStatus);

// Account cohort (friends & family / generated / testing / unknown) — staff-only.
// The bulk route is registered first so 'bulk' is never read as a :id.
router.get('/admin/users', requireGobhi, listUsersByCohort);
router.delete('/admin/users/:id/data/:scope', requireGobhi, deleteAdminUserData);
router.patch('/admin/users/cohort/bulk', requireGobhi, setAccountCohortBulk);
router.patch('/admin/users/:id/cohort', requireGobhi, setAccountCohort);

// Website /contact form submissions — public write, staff-only read
router.post('/contact', submitContact);
router.get('/admin/contact-messages', requireGobhi, listContact);
router.patch('/admin/contact-messages/:id', requireGobhi, updateContactRead);

// Website journey -> app install hand-off (see services/deferredLinkService.js)
router.post('/deferred-link', postDeferredLink);
router.post('/deferred-link/claim', claimDeferredLinkRoute);

// Website /careers job listings — public read (active only), staff-managed
router.get('/jobs', listPublicJobOpenings);
router.get('/admin/jobs', requireGobhi, listAdminJobOpenings);
router.post('/admin/jobs', requireGobhi, addJobOpening);
router.patch('/admin/jobs/:id', requireGobhi, updateJobOpeningStatus);
router.delete('/admin/jobs/:id', requireGobhi, removeJobOpening);

// Job applications submitted against a listing — public write, staff-only read
router.post('/jobs/:jobOpeningId/apply', uploadResume.single('resume'), submitApplication);
router.get('/admin/job-applications', requireGobhi, listApplications);
router.patch('/admin/job-applications/:id', requireGobhi, updateApplicationRead);

// Platform-wide reviews ("What users say about us" on /testimonials) — public
// read (approved only), customer-submitted (one per customer, upsert), gobhi-moderated.
router.get('/platform-reviews', listPublicPlatformReviews);
router.post('/platform-reviews', requireCustomer, submitPlatformReview);
router.get('/admin/platform-reviews', requireGobhi, listAdminPlatformReviews);
router.patch('/admin/platform-reviews/:id', requireGobhi, updatePlatformReviewApproval);
router.delete('/admin/platform-reviews/:id', requireGobhi, removePlatformReview);

export default router;
