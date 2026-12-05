// Self-service account security: forgotten password, reset by emailed link, change password.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import pool from '../db/pool.ts';
import { withTransaction } from '../db/tx.ts';
import { recordAudit } from '../services/audit.ts';
import { APP_URL, FROM, getTransporter } from '../services/emailNotifier.ts';
import { createLimiter } from '../utils/rateLimit.ts';
import { clearMfaCookie, issueSession, mfaRequiredFor, readMfaCookie } from './authController.ts';
import { requireAuth } from '../middleware/auth.ts';
import { decryptSecret, encryptSecret, generateSecret, verifyTotp } from '../utils/totp.ts';
import type { RequestHandler } from 'express';
import { authed, type Handler, type UserRow } from '../types.ts';

const RESET_TTL_MINUTES = 60;
const MIN_PASSWORD = 8;
// Every forgot request counts (not just failures): it sends email and must not be a spam cannon.
const forgotLimiter = createLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const str = (v: unknown) => (typeof v === 'string' ? v : '');

async function sendResetEmail(user: Pick<UserRow, 'id' | 'email'>, token: string) {
  const transporter = getTransporter();
  if (!transporter) {
    console.warn(`[Account] password reset requested for user ${user.id}, but SMTP is not configured`);
    return;
  }
  try {
    await transporter.sendMail({
      from: FROM,
      to: user.email,
      subject: 'Reset your Dispatchly password',
      text:
        `Someone asked to reset your Dispatchly password. If it was you, open this link within ` +
        `${RESET_TTL_MINUTES} minutes:\n\n${APP_URL}/reset-password?token=${token}\n\n` +
        'If it was not you, ignore this email; your password stays the same.',
    });
  } catch (err) {
    console.error(`[Account] reset email for user ${user.id} failed:`, (err as Error).message);
  }
}

/**
 * POST /api/auth/forgot { email } — always 200 { ok: true }, whether or not the account exists.
 * shortcut: a known address takes a little longer (DB write + email); fine for this app, queue the
 * email if response timing ever matters.
 */
const forgotPassword: Handler = async (req, res, next) => {
  try {
    if (forgotLimiter.isBlocked(req.ip)) {
      return res.status(429).json({ error: 'Too many requests — try again in 15 minutes' });
    }
    forgotLimiter.fail(req.ip);

    const email = str(req.body.email).trim().toLowerCase();
    const {
      rows: [user],
    } = await pool.query<Pick<UserRow, 'id' | 'email'>>(
      `SELECT id, email FROM users WHERE email = $1 AND is_active AND auth_provider = 'password'`,
      [email]
    );
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      await withTransaction(async (client) => {
        // Only the newest link works.
        await client.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [
          user.id,
        ]);
        await client.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, NOW() + make_interval(mins => $3))`,
          [user.id, sha256(token), RESET_TTL_MINUTES]
        );
      });
      await sendResetEmail(user, token);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

/** POST /api/auth/reset { token, password } — single use; ends every existing session. */
const resetPassword: Handler = async (req, res, next) => {
  try {
    const token = str(req.body.token);
    const password = str(req.body.password);
    if (password.length < MIN_PASSWORD) {
      return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters` });
    }
    const hash = await bcrypt.hash(password, 12);

    const user = await withTransaction(async (client) => {
      // Claim the token atomically: two simultaneous submits cannot both use it.
      const {
        rows: [t],
      } = await client.query<{ user_id: number }>(
        `UPDATE password_reset_tokens SET used_at = NOW()
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() RETURNING user_id`,
        [sha256(token)]
      );
      if (!t) return null;
      const {
        rows: [u],
      } = await client.query<Pick<UserRow, 'id' | 'name'>>(
        // App clock, not NOW(): requireAuth compares this with the JWT iat, which the app's clock set.
        `UPDATE users SET password_hash = $1, password_changed_at = $3, updated_at = NOW()
         WHERE id = $2 AND is_active RETURNING id, name`,
        [hash, t.user_id, new Date()]
      );
      if (!u) return null;
      await recordAudit(client, {
        entityType: 'user',
        entityId: u.id,
        action: 'password_reset',
        actor: { userId: u.id, name: u.name },
        ip: req.ip,
      });
      return u;
    });
    if (!user) return res.status(400).json({ error: 'This reset link is invalid or has expired' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

/** POST /api/auth/change-password { current_password, new_password } — other sessions end; this one is renewed. */
const changePassword: Handler = async (req, res, next) => {
  try {
    const current = str(req.body.current_password);
    const next_ = str(req.body.new_password);
    if (next_.length < MIN_PASSWORD) {
      return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters` });
    }
    const {
      rows: [user],
    } = await pool.query<UserRow>('SELECT * FROM users WHERE id = $1', [authed(req).userId]);
    if (!user || !(await bcrypt.compare(current, user.password_hash))) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }
    await withTransaction(async (client) => {
      await client.query(
        'UPDATE users SET password_hash = $1, password_changed_at = $3, updated_at = NOW() WHERE id = $2',
        [await bcrypt.hash(next_, 12), user.id, new Date()] // app clock, like the JWT iat
      );
      await recordAudit(client, {
        entityType: 'user',
        entityId: user.id,
        action: 'user_updated',
        actor: { userId: user.id, name: user.name },
        ip: req.ip,
        changes: [{ field: 'password', old: null, new: null }],
      });
    });
    res.json({ ok: true, user: issueSession(res, user) });
  } catch (err) {
    next(err);
  }
};

// ─── TOTP MFA ────────────────────────────────────────────────────────────────

// Wrong codes per user: 5 per 15 minutes (a 6-digit code must not be guessable by brute force).
const mfaLimiter = createLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });
const RECOVERY_CODES = 8;
const RECOVERY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const recoveryCode = () => Array.from({ length: 10 }, () => RECOVERY_ALPHABET[crypto.randomInt(36)]).join('');
const lastStep = (u: UserRow) => (u.mfa_last_step === null ? null : Number(u.mfa_last_step));

const loadUser = async (id: number) =>
  (await pool.query<UserRow>('SELECT * FROM users WHERE id = $1 AND is_active', [id])).rows[0] ?? null;

/** Claim a TOTP step atomically, so the same code cannot be used twice (two tabs, a replay). */
async function claimStep(userId: number, step: number) {
  const { rowCount } = await pool.query(
    'UPDATE users SET mfa_last_step = $2 WHERE id = $1 AND (mfa_last_step IS NULL OR mfa_last_step < $2)',
    [userId, step]
  );
  return rowCount === 1;
}

/** 'totp' or 'recovery' if `code` is a valid second factor for this user (consuming it), else null. */
async function checkSecondFactor(user: UserRow, code: string, allowRecovery: boolean) {
  if (!user.mfa_secret_enc) return null;
  if (/^\d{6}$/.test(code)) {
    const step = verifyTotp(decryptSecret(user.mfa_secret_enc), code, Date.now(), lastStep(user));
    return step !== null && (await claimStep(user.id, step)) ? 'totp' : null;
  }
  const rc = code.toLowerCase();
  if (allowRecovery && /^[a-z0-9]{10}$/.test(rc)) {
    for (const hash of user.mfa_recovery_hashes ?? []) {
      if (await bcrypt.compare(rc, hash)) {
        const { rowCount } = await pool.query(
          'UPDATE users SET mfa_recovery_hashes = array_remove(mfa_recovery_hashes, $2) WHERE id = $1 AND $2 = ANY(mfa_recovery_hashes)',
          [user.id, hash]
        );
        return rowCount === 1 ? 'recovery' : null;
      }
    }
  }
  return null;
}

/** POST /api/auth/mfa/verify { code } — second login step; needs the 'mfa' cookie from login. */
const verifyMfa: Handler = async (req, res, next) => {
  try {
    const userId = readMfaCookie(req, 'mfa');
    if (!userId) return res.status(401).json({ error: 'Your sign-in expired — enter your password again' });
    if (mfaLimiter.isBlocked(userId)) {
      return res.status(429).json({ error: 'Too many wrong codes — try again in 15 minutes' });
    }
    const user = await loadUser(userId);
    if (!user?.mfa_enabled_at) return res.status(401).json({ error: 'Your sign-in expired — enter your password again' });

    const method = await checkSecondFactor(user, str(req.body.code).trim(), true);
    if (!method) {
      mfaLimiter.fail(userId);
      return res.status(400).json({ error: 'That code is not valid' });
    }
    mfaLimiter.reset(userId);
    clearMfaCookie(res);
    await recordAudit(pool, {
      entityType: 'user',
      entityId: user.id,
      action: 'login',
      actor: { userId: user.id, name: user.name },
      ip: req.ip,
      changes: [{ field: 'method', old: null, new: method === 'totp' ? 'mfa' : 'recovery_code' }],
    });
    res.json({ user: issueSession(res, user) });
  } catch (err) {
    next(err);
  }
};

/** Setup and enable accept a normal session, or the 'mfa_setup' cookie a must-enrol role gets at login. */
const mfaSetupUser: RequestHandler = (req, res, next) => {
  const id = readMfaCookie(req, 'mfa_setup');
  if (id) {
    res.locals.mfaUserId = id;
    res.locals.viaSetup = true;
    return next();
  }
  requireAuth(req, res, (err?: unknown) => {
    if (err) return next(err);
    res.locals.mfaUserId = authed(req).userId;
    next();
  });
};

/** POST /api/auth/mfa/setup — a new secret (stored encrypted, not active until enable). */
const setupMfa: Handler = async (req, res, next) => {
  try {
    const user = await loadUser(res.locals.mfaUserId);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    if (user.mfa_enabled_at) return res.status(409).json({ error: 'Two-step sign-in is already on' });
    const secret = generateSecret();
    await pool.query('UPDATE users SET mfa_secret_enc = $1 WHERE id = $2', [encryptSecret(secret), user.id]);
    const otpauthUrl =
      `otpauth://totp/Dispatchly:${encodeURIComponent(user.email)}` +
      `?secret=${secret}&issuer=Dispatchly&algorithm=SHA1&digits=6&period=30`;
    res.json({ otpauthUrl, secret });
  } catch (err) {
    next(err);
  }
};

/** POST /api/auth/mfa/enable { code } — turns it on, returns recovery codes once. */
const enableMfa: Handler = async (req, res, next) => {
  try {
    const user = await loadUser(res.locals.mfaUserId);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    if (user.mfa_enabled_at || !user.mfa_secret_enc) return res.status(400).json({ error: 'Start setup first' });
    if (mfaLimiter.isBlocked(user.id)) return res.status(429).json({ error: 'Too many wrong codes — try again in 15 minutes' });
    const step = verifyTotp(decryptSecret(user.mfa_secret_enc), str(req.body.code).trim());
    if (step === null) {
      mfaLimiter.fail(user.id);
      return res.status(400).json({ error: 'That code is not valid — check the time on your phone' });
    }
    const codes = Array.from({ length: RECOVERY_CODES }, recoveryCode);
    const hashes = await Promise.all(codes.map((c) => bcrypt.hash(c, 10)));
    await withTransaction(async (client) => {
      await client.query(
        'UPDATE users SET mfa_enabled_at = NOW(), mfa_last_step = $2, mfa_recovery_hashes = $3 WHERE id = $1',
        [user.id, step, hashes]
      );
      await recordAudit(client, {
        entityType: 'user',
        entityId: user.id,
        action: 'mfa_enabled',
        actor: { userId: user.id, name: user.name },
        ip: req.ip,
      });
    });
    mfaLimiter.reset(user.id);
    if (res.locals.viaSetup) {
      // Enrolling was the last step of signing in.
      clearMfaCookie(res);
      issueSession(res, user);
      await recordAudit(pool, { entityType: 'user', entityId: user.id, action: 'login', actor: { userId: user.id, name: user.name }, ip: req.ip });
    }
    res.json({ recoveryCodes: codes });
  } catch (err) {
    next(err);
  }
};

/** POST /api/auth/mfa/disable { password, code } — both, so a stolen session alone cannot turn it off. */
const disableMfa: Handler = async (req, res, next) => {
  try {
    const user = await loadUser(authed(req).userId);
    if (!user?.mfa_enabled_at) return res.status(400).json({ error: 'Two-step sign-in is not on' });
    if (mfaLimiter.isBlocked(user.id)) return res.status(429).json({ error: 'Too many wrong codes — try again in 15 minutes' });
    const passwordOk = await bcrypt.compare(str(req.body.password), user.password_hash);
    if (!passwordOk || !(await checkSecondFactor(user, str(req.body.code).trim(), false))) {
      mfaLimiter.fail(user.id);
      return res.status(400).json({ error: 'Password or code is not valid' });
    }
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET mfa_secret_enc = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL, mfa_recovery_hashes = NULL
         WHERE id = $1`,
        [user.id]
      );
      await recordAudit(client, {
        entityType: 'user',
        entityId: user.id,
        action: 'mfa_disabled',
        actor: { userId: user.id, name: user.name },
        ip: req.ip,
      });
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

/** GET /api/auth/mfa — { enabled, required } for the Security page. */
const mfaStatus: Handler = async (req, res, next) => {
  try {
    const user = await loadUser(authed(req).userId);
    res.json({ enabled: !!user?.mfa_enabled_at, required: mfaRequiredFor(authed(req).role) });
  } catch (err) {
    next(err);
  }
};

export {
  forgotPassword,
  resetPassword,
  changePassword,
  verifyMfa,
  mfaSetupUser,
  setupMfa,
  enableMfa,
  disableMfa,
  mfaStatus,
};
