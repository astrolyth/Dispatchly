import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool from '../db/pool.ts';
import { JWT_SECRET, JWT_EXPIRES_IN, COOKIE_NAME } from '../middleware/auth.ts';
import type { CookieOptions, Request, Response } from 'express';
import type { Handler, UserRow } from '../types.ts';
import { createLimiter } from '../utils/rateLimit.ts';
import { recordAudit } from '../services/audit.ts';

// Read at call time so env changes (tests, late dotenv) take effect without reloading the module.
const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure:
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === 'true'
      : process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  maxAge: 24 * 60 * 60 * 1000, // 24 h
  path: '/',
});

// ─── Brute-force guard: 10 failed logins per IP per 15 minutes ───────────────
const loginLimiter = createLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });

// ─── MFA step cookie ──────────────────────────────────────────────────────────
// Between "password OK" and "code OK" the browser holds only this 5-minute cookie. It is signed with a
// key derived from JWT_SECRET, so it can never be replayed as a session cookie (requireAuth uses JWT_SECRET).
const MFA_COOKIE = 'dispatchly_mfa';
const MFA_KEY = `${JWT_SECRET}:mfa-step`;
type MfaPurpose = 'mfa' | 'mfa_setup';

function setMfaCookie(res: Response, userId: number, purpose: MfaPurpose) {
  const token = jwt.sign({ userId, purpose }, MFA_KEY, { expiresIn: '5m' });
  res.cookie(MFA_COOKIE, token, { ...cookieOptions(), maxAge: 5 * 60 * 1000 });
}

/** The user id in a valid MFA cookie for this purpose, else null. */
function readMfaCookie(req: Request, purpose: MfaPurpose) {
  try {
    const claims = jwt.verify(req.cookies?.[MFA_COOKIE] ?? '', MFA_KEY) as { userId?: number; purpose?: string };
    return claims.purpose === purpose && Number.isInteger(claims.userId) ? (claims.userId as number) : null;
  } catch {
    return null;
  }
}

const clearMfaCookie = (res: Response) => res.clearCookie(MFA_COOKIE, { path: '/' });

// Roles that must enrol before getting a session (comma list, e.g. "admin,manager").
const mfaRequiredFor = (role: string) =>
  (process.env.MFA_REQUIRED_ROLES ?? '')
    .split(',')
    .map((r) => r.trim())
    .includes(role);

/** Sign a session JWT for this user, set the cookie, and return the public payload. */
function issueSession(res: Response, user: Pick<UserRow, 'id' | 'email' | 'name' | 'role' | 'department'>) {
  const payload = {
    userId: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    department: user.department,
  };
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  res.cookie(COOKIE_NAME, token, cookieOptions());
  return payload;
}

// ─── POST /api/auth/login ─────────────────────────────────────────────────────

const login: Handler = async (req, res, next) => {
  try {
    if (loginLimiter.isBlocked(req.ip)) {
      return res.status(429).json({ error: 'Too many failed logins — try again in 15 minutes' });
    }
    // JSON body: login form fields, used as strings once present (as before).
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const {
      rows: [user],
    } = await pool.query('SELECT * FROM users WHERE email = $1 AND is_active = TRUE', [
      email.trim().toLowerCase(),
    ]);

    const valid = user && (await bcrypt.compare(password, user.password_hash));
    if (!valid) {
      loginLimiter.fail(req.ip);
      // Never the attempted email: entity_id is null for unknown accounts.
      await recordAudit(pool, {
        entityType: 'user',
        entityId: user?.id ?? null,
        action: 'login_failed',
        actor: { userId: user?.id ?? null, name: user?.name ?? 'Unknown' },
        ip: req.ip,
      });
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    loginLimiter.reset(req.ip);
    // SSO-only deployments: password sign-in stays open for admins (break-glass). Checked after the
    // password, so a wrong password still says 401 and nothing reveals whether the account exists.
    if (process.env.PASSWORD_LOGIN_ENABLED === 'false' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Password sign-in is turned off — use single sign-on' });
    }
    // The password is only the first step for enrolled users, and for roles that must enrol.
    if (user.mfa_enabled_at) {
      setMfaCookie(res, user.id, 'mfa');
      return res.json({ mfaRequired: true });
    }
    if (mfaRequiredFor(user.role)) {
      setMfaCookie(res, user.id, 'mfa_setup');
      return res.json({ mfaSetupRequired: true });
    }
    await recordAudit(pool, { entityType: 'user', entityId: user.id, action: 'login', actor: { userId: user.id, name: user.name }, ip: req.ip });

    res.json({ user: issueSession(res, user) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/logout ────────────────────────────────────────────────────

const logout: Handler = (_req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ message: 'Logged out successfully' });
};

// ─── GET /api/auth/me ─────────────────────────────────────────────────────────

const me: Handler = (req, res) => {
  // req.user is set by requireAuth middleware
  res.json({ user: req.user });
};

export { login, logout, me, issueSession, setMfaCookie, readMfaCookie, clearMfaCookie, mfaRequiredFor };
