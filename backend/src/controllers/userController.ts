import bcrypt from 'bcryptjs';
import pool from '../db/pool.ts';
import { ROLES } from '../config/constants.ts';

import { updateAgentStatus } from '../services/scheduleManager.ts';
import { authed, isRole, type Handler } from '../types.ts';
import { diffFields, recordAudit } from '../services/audit.ts';

// Never the password hash or MFA secrets; only whether two-step sign-in is on.
const SAFE_FIELDS =
  'id, email, name, role, department, is_active, availability_status, skills, created_at, updated_at, (mfa_enabled_at IS NOT NULL) AS mfa_enabled';

/**
 * True when removing admin rights from userId would leave no active admin.
 * shortcut: check-then-write without a lock; two admins demoting each other at the
 * same instant could both pass. Fine for a handful of admins; use SERIALIZABLE if that changes.
 */
async function isLastActiveAdmin(userId: string) {
  const {
    rows: [target],
  } = await pool.query('SELECT role, is_active FROM users WHERE id = $1', [userId]);
  if (target?.role !== 'admin' || !target.is_active) return false;
  const {
    rows: [{ others }],
  } = await pool.query(
    `SELECT COUNT(*)::int AS others FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1`,
    [userId]
  );
  return others === 0;
}

// ─── GET /api/users ───────────────────────────────────────────────────────────

const getUsers: Handler = async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${SAFE_FIELDS} FROM users ORDER BY role ASC, name ASC`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/users/:id ───────────────────────────────────────────────────────

const getUser: Handler = async (req, res, next) => {
  try {
    const {
      rows: [user],
    } = await pool.query(`SELECT ${SAFE_FIELDS} FROM users WHERE id = $1`, [req.params.id]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/users ──────────────────────────────────────────────────────────

const createUser: Handler = async (req, res, next) => {
  try {
    // JSON body: email/password/name are used as strings once present, as before.
    const {
      email,
      password,
      name,
      role = 'client',
      department,
    } = req.body as {
      email?: string;
      password?: string;
      name?: string;
      role?: unknown;
      department?: unknown;
    };

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'email, password, and name are required' });
    }
    if (!isRole(role)) {
      return res.status(400).json({ error: `Invalid role. Must be one of: ${ROLES.join(', ')}` });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const hash = await bcrypt.hash(password, 12);

    const {
      rows: [user],
    } = await pool.query(
      `INSERT INTO users (email, password_hash, name, role, department)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${SAFE_FIELDS}`,
      [email.trim().toLowerCase(), hash, name.trim(), role, department || null]
    );
    await recordAudit(pool, {
      entityType: 'user',
      entityId: user.id,
      action: 'user_created',
      actor: { userId: authed(req).userId, name: authed(req).name },
      changes: [{ field: 'role', old: null, new: role }],
    });

    res.status(201).json(user);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === '23505') {
      // unique_violation on email
      return res.status(409).json({ error: 'A user with this email already exists' });
    }
    next(err);
  }
};

// ─── PATCH /api/users/:id ─────────────────────────────────────────────────────

const updateUser: Handler = async (req, res, next) => {
  try {
    const ALLOWED = ['name', 'role', 'department', 'is_active'];
    const sets = [];
    const values = [];

    // Password change (JSON body: used as a string once present, as before)
    const password = req.body.password as string | undefined;
    if (password) {
      if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters' });
      }
      sets.push(`password_hash = $${values.length + 1}`);
      values.push(await bcrypt.hash(password, 12));
      // An admin-set password also ends the user's old sessions (app clock, like the JWT iat).
      sets.push(`password_changed_at = $${values.length + 1}`);
      values.push(new Date());
    }

    ALLOWED.forEach((key) => {
      if (req.body[key] !== undefined) {
        if (key === 'role' && !isRole(req.body[key])) return;
        sets.push(`${key} = $${values.length + 1}`);
        values.push(req.body[key]);
      }
    });

    // An admin can clear someone's two-step sign-in (lost phone and recovery codes).
    const resetMfa = req.body.reset_mfa === true;
    if (resetMfa) {
      sets.push('mfa_secret_enc = NULL', 'mfa_enabled_at = NULL', 'mfa_last_step = NULL', 'mfa_recovery_hashes = NULL');
    }

    if (sets.length === 0) return res.status(400).json({ error: 'No valid fields to update' });

    const losesAdmin =
      (req.body.role !== undefined && req.body.role !== 'admin') || req.body.is_active === false;
    if (losesAdmin && (await isLastActiveAdmin(req.params.id))) {
      return res.status(400).json({ error: 'Cannot remove the last active admin account' });
    }

    const {
      rows: [before],
    } = await pool.query('SELECT name, role, department, is_active FROM users WHERE id = $1', [req.params.id]);

    sets.push(`updated_at = $${values.length + 1}`);
    values.push(new Date());
    values.push(req.params.id);

    const {
      rows: [user],
    } = await pool.query(
      `UPDATE users SET ${sets.join(', ')}
       WHERE id = $${values.length}
       RETURNING ${SAFE_FIELDS}`,
      values
    );

    if (!user) return res.status(404).json({ error: 'User not found' });
    // A password change is recorded by name only, never the hash.
    const changes = [
      ...diffFields(before, user, ALLOWED),
      ...(password ? [{ field: 'password', old: null, new: null }] : []),
      ...(resetMfa ? [{ field: 'mfa', old: null, new: 'reset' }] : []),
    ];
    if (changes.length) {
      await recordAudit(pool, {
        entityType: 'user',
        entityId: user.id,
        action: 'user_updated',
        actor: { userId: authed(req).userId, name: authed(req).name },
        changes,
      });
    }
    res.json(user);
  } catch (err) {
    next(err);
  }
};

// ─── DELETE /api/users/:id (soft-delete / deactivate) ────────────────────────

const deactivateUser: Handler = async (req, res, next) => {
  try {
    // Cannot deactivate yourself
    if (parseInt(req.params.id, 10) === authed(req).userId) {
      return res.status(400).json({ error: 'Cannot deactivate your own account' });
    }
    if (await isLastActiveAdmin(req.params.id)) {
      return res.status(400).json({ error: 'Cannot deactivate the last active admin account' });
    }

    const {
      rows: [user],
    } = await pool.query(
      `UPDATE users SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1
       RETURNING ${SAFE_FIELDS}`,
      [req.params.id]
    );

    if (!user) return res.status(404).json({ error: 'User not found' });
    await recordAudit(pool, {
      entityType: 'user',
      entityId: user.id,
      action: 'user_deactivated',
      actor: { userId: authed(req).userId, name: authed(req).name },
      changes: [{ field: 'is_active', old: 'true', new: 'false' }],
    });
    res.json(user);
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/staff — staff users for assignment dropdowns ────────────────────
// Accessible to admin + manager (non-admin staff can also see this for routing purposes)

const getStaff: Handler = async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${SAFE_FIELDS}
       FROM users
       WHERE role IN ('admin','manager','agent','technician','specialist')
         AND is_active = TRUE
       ORDER BY role ASC, name ASC`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/users/me/availability ─────────────────────────────────────────

const updateAvailability: Handler = async (req, res, next) => {
  try {
    const { availability_status } = req.body;
    const VALID = ['available', 'on_call', 'offline', 'busy'];
    if (typeof availability_status !== 'string' || !VALID.includes(availability_status)) {
      return res
        .status(400)
        .json({ error: `availability_status must be one of: ${VALID.join(', ')}` });
    }
    // Go through the status engine so current_status (used by routing) and the log stay in sync
    await updateAgentStatus(
      authed(req).userId,
      availability_status,
      authed(req).userId,
      false,
      'Set from on-call page'
    );
    const {
      rows: [user],
    } = await pool.query(`SELECT ${SAFE_FIELDS} FROM users WHERE id = $1`, [authed(req).userId]);
    res.json(user);
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/users/:id/skills ─────────────────────────────────────────────

const updateSkills: Handler = async (req, res, next) => {
  try {
    const { skills } = req.body;
    if (!Array.isArray(skills)) {
      return res.status(400).json({ error: 'skills must be an array' });
    }
    const {
      rows: [user],
    } = await pool.query(
      `UPDATE users SET skills = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING ${SAFE_FIELDS}`,
      [skills, req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    next(err);
  }
};

export {
  getUsers,
  getUser,
  createUser,
  updateUser,
  deactivateUser,
  getStaff,
  updateAvailability,
  updateSkills,
};
