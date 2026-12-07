import { Router } from 'express';
import { login, logout, me } from '../controllers/authController.ts';
import {
  changePassword,
  disableMfa,
  enableMfa,
  forgotPassword,
  mfaSetupUser,
  mfaStatus,
  resetPassword,
  setupMfa,
  verifyMfa,
} from '../controllers/accountController.ts';
import { authConfig, oidcCallback, oidcStart } from '../controllers/oidcController.ts';
import { requireAuth } from '../middleware/auth.ts';

const router = Router();

router.post('/login', login);
router.post('/logout', requireAuth, logout);
router.get('/me', requireAuth, me);

// Password reset (public, rate limited) and change (signed in)
router.post('/forgot', forgotPassword);
router.post('/reset', resetPassword);
router.post('/change-password', requireAuth, changePassword);

// Two-step sign-in (TOTP). verify needs the login step cookie; setup/enable take a session or the setup cookie.
router.post('/mfa/verify', verifyMfa);
router.post('/mfa/setup', mfaSetupUser, setupMfa);
router.post('/mfa/enable', mfaSetupUser, enableMfa);
router.post('/mfa/disable', requireAuth, disableMfa);
router.get('/mfa', requireAuth, mfaStatus);

// Single sign-on (OIDC) and what the login page should show
router.get('/config', authConfig);
router.get('/oidc/start', oidcStart);
router.get('/oidc/callback', oidcCallback);

export default router;
