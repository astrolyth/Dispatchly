/**
 * Schedule Manager
 *
 * Two responsibilities:
 *   1. updateAgentStatus() — single-source status change with history log
 *   2. start()             — cron (every minute) that auto-transitions statuses
 *                            based on work_schedules and oncall_schedules
 *
 * Status machine (valid transitions):
 *
 *   off_duty  ──[shift start]──► on_duty
 *   offline   ──[login]────────► on_duty / available
 *   on_duty   ──[manual]───────► available, busy, break, lunch, training, meeting
 *   available ──[assigned ticket]► busy
 *   busy      ──[ticket resolved]► available / on_duty
 *   *         ──[on-call start]──► on_call
 *   on_call   ──[on-call end]───► on_duty / off_duty (based on schedule)
 *   *         ──[shift end]──────► off_duty
 *   *         ──[logout]─────────► offline
 *
 * Statuses that managers/supervisors may force-set on their reports:
 *   on_duty, off_duty, break, meeting, training
 */

import cron from 'node-cron';
import pool from '../db/pool.ts';
import { notify } from './notifier.ts';
import { localTime } from '../utils/sla.ts';
import type { UserRow, WorkScheduleRow } from '../types.ts';

// Statuses where shift auto-transitions should NOT apply
// (on_call is managed separately by the on-call schedule)
const PROTECTED_STATUSES = new Set(['on_call', 'offline']);

// Statuses that count as "working" and should transition to off_duty at shift end
const WORKING_STATUSES = new Set([
  'on_duty',
  'available',
  'busy',
  'break',
  'lunch',
  'training',
  'meeting',
]);

// ─── Core: update a user's status with full audit trail ─────────────────────

/**
 * @param {number}  userId
 * @param {string}  newStatus
 * @param {number|null} setByUserId   null = system/automatic
 * @param {boolean} isAutomatic
 * @param {string}  [reason]
 */
async function updateAgentStatus(
  userId: number,
  newStatus: string,
  setByUserId: number | null = null,
  isAutomatic = false,
  reason: string | null = null
) {
  // Fetch current status
  const {
    rows: [user],
  } = await pool.query<Pick<UserRow, 'current_status' | 'name'>>(
    'SELECT current_status, name FROM users WHERE id = $1',
    [userId]
  );
  if (!user) return null;

  const previousStatus = user.current_status;
  if (previousStatus === newStatus) return null; // no-op

  // Close the previous log entry
  await pool.query(
    `
    UPDATE agent_status_log
    SET ended_at = NOW()
    WHERE user_id = $1 AND ended_at IS NULL
  `,
    [userId]
  );

  // Update the user record
  await pool.query(
    `
    UPDATE users
    SET current_status          = $1,
        current_status_reason   = $2,
        current_status_since    = NOW(),
        current_status_set_by   = $3,
        -- Keep availability_status in sync for backward compat
        availability_status = CASE
          WHEN $1 IN ('available','on_duty') THEN 'available'
          WHEN $1 = 'on_call' THEN 'on_call'
          WHEN $1 = 'busy'    THEN 'busy'
          ELSE 'offline'
        END
    WHERE id = $4
  `,
    [newStatus, reason, setByUserId, userId]
  );

  // Write new log entry
  await pool.query(
    `
    INSERT INTO agent_status_log (user_id, status, previous_status, reason, set_by_user_id, is_automatic)
    VALUES ($1, $2, $3, $4, $5, $6)
  `,
    [userId, newStatus, previousStatus, reason, setByUserId, isAutomatic]
  );

  return { userId, previousStatus, newStatus, reason };
}

// ─── Shift hours are in the schedule's own time zone, not the server's ───────

/** Is `now` inside this work_schedules row's shift? */
function inShiftNow(
  sched: Pick<WorkScheduleRow, 'timezone' | 'work_days' | 'start_hour' | 'end_hour'>,
  now = new Date()
) {
  const { day, hour } = localTime(sched.timezone, now);
  const workDays = sched.work_days || [1, 2, 3, 4, 5];
  return workDays.includes(day) && hour >= sched.start_hour && hour < sched.end_hour;
}

// ─── Check if a user is currently within their scheduled work hours ──────────

async function isUserInShift(userId: number) {
  const {
    rows: [sched],
  } = await pool.query<WorkScheduleRow>('SELECT * FROM work_schedules WHERE user_id = $1', [
    userId,
  ]);
  if (!sched || sched.schedule_type === 'exempt') return false;
  return inShiftNow(sched);
}

// ─── Main schedule check (runs every minute) ─────────────────────────────────

async function runScheduleCheck() {
  const now = new Date();

  // ── 1. Shift start/end transitions ────────────────────────────────────────────
  const { rows: schedules } = await pool.query<
    WorkScheduleRow & { current_status: string; uid: number; name: string }
  >(`
    SELECT ws.*, u.current_status, u.id AS uid, u.name
    FROM work_schedules ws
    JOIN users u ON u.id = ws.user_id
    WHERE u.is_active = TRUE
      AND ws.schedule_type != 'exempt'
      AND (ws.effective_from IS NULL OR ws.effective_from <= CURRENT_DATE)
      AND (ws.effective_until IS NULL OR ws.effective_until >= CURRENT_DATE)
  `);

  for (const sched of schedules) {
    const inShift = inShiftNow(sched, now);

    if (PROTECTED_STATUSES.has(sched.current_status)) continue;

    if (inShift && ['off_duty', 'offline'].includes(sched.current_status)) {
      // Shift starting — move to on_duty
      await updateAgentStatus(sched.uid, 'on_duty', null, true, 'Shift started (auto)');
    } else if (!inShift && WORKING_STATUSES.has(sched.current_status)) {
      // Shift ending — move to off_duty
      await updateAgentStatus(sched.uid, 'off_duty', null, true, 'Shift ended (auto)');
    }
  }

  // ── 2. On-call schedule transitions ─────────────────────────────────────────
  // Starting on-call slots (started within the last minute)
  const { rows: startingOncall } = await pool.query<{ user_id: number; current_status: string }>(`
    SELECT DISTINCT s.user_id, u.current_status
    FROM oncall_schedules s
    JOIN users u ON u.id = s.user_id
    WHERE s.start_time <= NOW() AND s.end_time > NOW()
      -- State, not a 1-minute window: a missed tick (restart, slow run) still starts the slot,
      -- and a status someone picked by hand after the slot began is left alone.
      AND NOT EXISTS (
        SELECT 1 FROM agent_status_log l
        WHERE l.user_id = s.user_id AND l.started_at >= s.start_time AND NOT l.is_automatic
      )
      AND u.current_status != 'on_call'
      AND u.is_active = TRUE
  `);

  for (const row of startingOncall) {
    await updateAgentStatus(row.user_id, 'on_call', null, true, 'On-call period started (auto)');
    await notify(
      row.user_id,
      null,
      'ticket_assigned',
      '📟 Your on-call shift has started. You are now on call.'
    );
  }

  // Ending on-call slots
  const { rows: endingOncall } = await pool.query<{ user_id: number; current_status: string }>(`
    SELECT DISTINCT s.user_id, u.current_status
    FROM oncall_schedules s
    JOIN users u ON u.id = s.user_id
    WHERE s.end_time <= NOW()
      AND COALESCE(u.current_status_since, '-infinity') < s.end_time -- on call since before this slot ended
      AND u.current_status = 'on_call'
      AND u.is_active = TRUE
      AND NOT EXISTS (
        SELECT 1 FROM oncall_schedules o
        WHERE o.user_id = s.user_id AND o.start_time <= NOW() AND o.end_time > NOW()
      )
  `);

  for (const row of endingOncall) {
    const inShift = await isUserInShift(row.user_id);
    const nextStatus = inShift ? 'on_duty' : 'off_duty';
    await updateAgentStatus(row.user_id, nextStatus, null, true, 'On-call period ended (auto)');
    await notify(row.user_id, null, 'ticket_updated', '📟 Your on-call shift has ended.');
  }
}

// ─── Transition busy agents back to on_duty when ticket resolves ─────────────

async function onTicketResolved(assignedUserId: number | null) {
  if (!assignedUserId) return;
  const {
    rows: [user],
  } = await pool.query<Pick<UserRow, 'current_status'>>(
    'SELECT current_status FROM users WHERE id = $1',
    [assignedUserId]
  );
  if (user?.current_status !== 'busy') return;

  // Check if they still have other open tickets
  const {
    rows: [{ count }],
  } = await pool.query<{ count: number }>(
    `
    SELECT COUNT(*)::int AS count
    FROM tickets
    WHERE assigned_to_user_id = $1
      AND status NOT IN ('Resolved','Closed','Pending Approval')
  `,
    [assignedUserId]
  );

  if (count === 0) {
    const inShift = await isUserInShift(assignedUserId);
    await updateAgentStatus(
      assignedUserId,
      inShift ? 'available' : 'off_duty',
      null,
      true,
      'All assigned tickets resolved'
    );
  }
}

// ─── Start cron ──────────────────────────────────────────────────────────────

function start() {
  console.log('[ScheduleManager] Starting — auto-status transitions every minute');

  // Run immediately on start
  runScheduleCheck().catch((err) =>
    console.error('[ScheduleManager] Startup check error:', err.message)
  );

  // Then every minute
  cron.schedule('* * * * *', () => {
    runScheduleCheck().catch((err) => console.error('[ScheduleManager] Check error:', err.message));
  });
}

export { start, updateAgentStatus, isUserInShift, inShiftNow, onTicketResolved, runScheduleCheck };
