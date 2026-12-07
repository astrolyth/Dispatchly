import jwt from 'jsonwebtoken';
import type { JwtPayload, SignOptions } from 'jsonwebtoken';
import type { RequestHandler } from 'express';
import pool from '../db/pool.ts';
import type { AuthUser, Role, UserRow } from '../types.ts';

const JWT_SECRET = process.env.JWT_SECRET ?? '';
// Env boundary: jsonwebtoken types expiresIn as an ms-style literal; jwt.sign validates it at runtime.
const JWT_EXPIRES_IN = (process.env.JWT_EXPIRES_IN || '24h') as NonNullable<SignOptions['expiresIn']>;
const COOKIE_NAME = 'dispatchly_token';

// A missing or placeholder secret lets anyone forge an admin token, so refuse to start.
if (!JWT_SECRET || JWT_SECRET.length < 32 || JWT_SECRET.startsWith('changeme')) {
  throw new Error(
    'JWT_SECRET must be a random string of at least 32 characters (e.g. `openssl rand -hex 32`)'
  );
}

/**
 * Require a valid JWT cookie. Attaches req.user = { userId, email, name, role, department }.
 * Role and active flag come from the DB on every request, so deactivation/demotion apply at once.
 */
const requireAuth: RequestHandler = async (req, res, next) => {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  let payload: string | JwtPayload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.status(401).json({ error: 'Session expired — please log in again' });
  }

  // We only ever sign object payloads with these claims (authController.login).
  const claims = payload as Pick<AuthUser, 'userId' | 'email' | 'iat' | 'exp'>;

  try {
    const {
      rows: [user],
    } = await pool.query<Pick<UserRow, 'name' | 'role' | 'department' | 'is_active' | 'password_changed_at'>>(
      'SELECT name, role, department, is_active, password_changed_at FROM users WHERE id = $1',
      [claims.userId]
    );
    if (!user?.is_active) {
      res.clearCookie(COOKIE_NAME, { path: '/' });
      return res.status(401).json({ error: 'Account is disabled — please contact an admin' });
    }
    // A password change or reset ends every session issued before it. iat has 1 s resolution, so a
    // token from the same second passes; -infinity (pre-migration users) is never finite, so never trips.
    const changedAt = new Date(user.password_changed_at).getTime();
    if (Number.isFinite(changedAt) && (claims.iat ?? 0) < Math.floor(changedAt / 1000)) {
      res.clearCookie(COOKIE_NAME, { path: '/' });
      return res.status(401).json({ error: 'Session expired — please log in again' });
    }
    req.user = { ...claims, name: user.name, role: user.role, department: user.department };
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Require one of the given roles (admin always passes).
 * Must be used after requireAuth.
 *
 * Usage: requireRole('admin', 'manager')
 */
const requireRole =
  (...roles: Role[]): RequestHandler =>
  (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.role === 'admin') return next(); // admin bypasses all role checks
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions for this action' });
    }
    next();
  };

export { requireAuth, requireRole, JWT_SECRET, JWT_EXPIRES_IN, COOKIE_NAME };
