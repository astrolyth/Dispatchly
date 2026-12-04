import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool from '../db/pool.ts';
import { JWT_SECRET, JWT_EXPIRES_IN, COOKIE_NAME } from '../middleware/auth.ts';
import type { CookieOptions } from 'express';
import type { Handler } from '../types.ts';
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
// shortcut: in-memory and per process; move to Redis/DB once more than one API process runs.
const FAIL_LIMIT = 10;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string | undefined, { count: number; resetAt: number }>(); // ip → { count, resetAt }

function isBlocked(ip: string | undefined) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() > f.resetAt) {
    failures.delete(ip);
    return false;
  }
  return f.count >= FAIL_LIMIT;
}

function recordFailure(ip: string | undefined) {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || now > f.resetAt) failures.set(ip, { count: 1, resetAt: now + WINDOW_MS });
  else f.count++;
  // Keep memory bounded under a spray from many IPs
  if (failures.size > 10000) {
    for (const [k, v] of failures) if (now > v.resetAt) failures.delete(k);
  }
}

// ─── POST /api/auth/login ─────────────────────────────────────────────────────

const login: Handler = async (req, res, next) => {
  try {
    if (isBlocked(req.ip)) {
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
      recordFailure(req.ip);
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
    failures.delete(req.ip);
    await recordAudit(pool, { entityType: 'user', entityId: user.id, action: 'login', actor: { userId: user.id, name: user.name }, ip: req.ip });

    const payload = {
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      department: user.department,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
    res.cookie(COOKIE_NAME, token, cookieOptions());
    res.json({ user: payload });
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

export { login, logout, me };
