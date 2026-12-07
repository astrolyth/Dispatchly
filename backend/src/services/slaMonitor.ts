/**
 * SLA Monitor — runs every 5 minutes.
 *
 * 1. Loads business hours config from DB (refreshed each run).
 * 2. Checks every open ticket's primary SLA (sla_minutes):
 *      ≥75% elapsed → "At Risk"  alert (deduped via sla_alerts)
 *      >100% elapsed → "Breached" alert + auto-escalation (deduped)
 * 3. Checks all active ticket_slas (OLA / UC / secondary SLAs):
 *      ≥75% → at-risk alert on the record
 *      >100% → breach alert + marks record as breached
 */

import cron from 'node-cron';
import pool from '../db/pool.ts';
import { computeSla, computeTicketSla, setBusinessHoursConfig } from '../utils/sla.ts';
import { managerIds, notifyMany, shortTitle } from './notifier.ts';
import { ESCALATION_TEAMS } from '../config/constants.ts';
import { backfillRoadDistances } from './roadBackfill.ts';
import { recordAudit } from './audit.ts';
import type {
  BusinessHoursConfigRow,
  SlaDefinitionRow,
  TicketRow,
  TicketSlaRow,
  TicketStatus,
} from '../types.ts';

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function tryFireAlert(ticketId: number, alertType: string) {
  try {
    await pool.query(`INSERT INTO sla_alerts (ticket_id, alert_type) VALUES ($1,$2)`, [
      ticketId,
      alertType,
    ]);
    return true; // first time this alert has fired
  } catch {
    return false; // unique constraint → already fired
  }
}

// ─── Load & cache business hours config ──────────────────────────────────────

async function refreshBusinessHoursConfig() {
  try {
    const { rows } = await pool.query<BusinessHoursConfigRow>(
      'SELECT * FROM business_hours_config WHERE id = 1'
    );
    if (rows.length) setBusinessHoursConfig(rows[0]);
  } catch {
    // Table may not exist yet during first migration — silently skip
  }
}

// ─── Primary SLA check (tickets.sla_minutes) ─────────────────────────────────

// True while at least one of the three one-time alerts could still fire.
function needsSlaCheck(ticket: { status: string }, firedAlertTypes: string[]) {
  const fired = new Set(firedAlertTypes);
  return (
    !fired.has('at_risk') ||
    !fired.has('breached') ||
    (!fired.has('auto_escalated') && ticket.status !== 'Escalated')
  );
}

async function checkPrimarySlas(managerIds: number[]) {
  // Wall-clock elapsed >= business-hours elapsed, so this is only a necessary condition. 0.745 not 0.75: computeSla rounds pct, so 74.5% already alerts.
  const { rows } = await pool.query<
    TicketRow & { assigned_user_id: number | null; fired_alerts: string[] }
  >(`
    SELECT t.id, t.title, t.status, t.category, t.priority, t.created_at, t.sla_minutes, t.sla_paused_minutes,
           u.id AS assigned_user_id,
           COALESCE((SELECT array_agg(a.alert_type) FROM sla_alerts a WHERE a.ticket_id = t.id), '{}') AS fired_alerts
    FROM   tickets t
    LEFT   JOIN users u ON u.id = t.assigned_to_user_id
    WHERE  t.status NOT IN ('Resolved','Closed','Pending Approval')
      AND  t.sla_minutes IS NOT NULL
      AND  t.sla_paused_at IS NULL
      AND  t.created_at <= NOW() - make_interval(secs => t.sla_minutes * 60 * 0.745)
  `);
  const tickets = rows.filter((t) => needsSlaCheck(t, t.fired_alerts));

  for (const ticket of tickets) {
    const sla = computeSla(ticket);
    if (sla.minutesRemaining === null) continue; // Resolved — unreachable, the query excludes them
    const pct = sla.pct;
    if (pct < 75) continue;

    const title = shortTitle(ticket.title);

    if (pct >= 75 && pct <= 100) {
      // ── At Risk ────────────────────────────────────────────────────────────
      const fired = await tryFireAlert(ticket.id, 'at_risk');
      if (!fired) continue;

      const msg = `⚠️ SLA at risk: "${title}" — ${pct}% elapsed (${sla.minutesRemaining < 0 ? 'overdue' : `${sla.minutesRemaining}m remaining`})`;
      const recipients = new Set(managerIds);
      if (ticket.assigned_user_id) recipients.add(ticket.assigned_user_id);
      await notifyMany([...recipients], ticket.id, 'sla_at_risk', msg);
    }

    if (pct > 100) {
      // ── Breached ──────────────────────────────────────────────────────────
      const fired = await tryFireAlert(ticket.id, 'breached');
      if (fired) {
        const overdueMins = Math.abs(sla.minutesRemaining);
        const msg = `🚨 SLA breached: "${title}" — overdue by ${overdueMins} minute${overdueMins !== 1 ? 's' : ''}`;
        const recipients = new Set(managerIds);
        if (ticket.assigned_user_id) recipients.add(ticket.assigned_user_id);
        await notifyMany([...recipients], ticket.id, 'sla_breached', msg);
      }

      // ── Auto-escalate ─────────────────────────────────────────────────────
      if (ticket.status !== 'Escalated') {
        const escalateFired = await tryFireAlert(ticket.id, 'auto_escalated');
        if (escalateFired) {
          await pool.query(
            `UPDATE tickets SET status = 'Escalated', updated_at = NOW() WHERE id = $1`,
            [ticket.id]
          );
          await pool.query(
            `INSERT INTO escalations (ticket_id, reason, escalated_to_team, escalated_by)
             VALUES ($1, 'Auto-escalated: SLA breached', $2, 'System (SLA breach)')`,
            [ticket.id, (ticket.category && ESCALATION_TEAMS[ticket.category]) || 'Tier 2 Support']
          );

          await recordAudit(pool, {
            entityType: 'ticket',
            entityId: ticket.id,
            action: 'escalated',
            actor: { name: 'System (SLA breach)' },
            changes: [{ field: 'status', old: ticket.status, new: 'Escalated' }],
          });

          const escMsg = `🚨 Auto-escalated: "${title}" exceeded SLA and was escalated automatically.`;
          const recipients = new Set(managerIds);
          if (ticket.assigned_user_id) recipients.add(ticket.assigned_user_id);
          await notifyMany([...recipients], ticket.id, 'auto_escalated', escMsg);

          console.log(`[SLAMonitor] Auto-escalated ticket #${ticket.id}`);
        }
      }
    }
  }
}

// ─── Multi-SLA check (ticket_slas table — OLA / UC / secondary SLAs) ─────────

async function checkMultiSlas(managerIds: number[]) {
  // Fetch all active ticket_sla records along with their definition and ticket
  const { rows } = await pool.query<
    TicketSlaRow &
      Pick<SlaDefinitionRow, 'target_minutes' | 'applies_business_hours'> & {
        def_name: string;
        def_type: string;
        ticket_title: string;
        ticket_status: TicketStatus;
        assigned_to_user_id: number | null;
      }
  >(`
    SELECT
      ts.*,
      sd.name        AS def_name,
      sd.type        AS def_type,
      sd.target_minutes,
      sd.applies_business_hours,
      t.title        AS ticket_title,
      t.status       AS ticket_status,
      t.assigned_to_user_id
    FROM ticket_slas ts
    JOIN sla_definitions sd ON sd.id = ts.definition_id
    JOIN tickets t          ON t.id  = ts.ticket_id
    WHERE ts.status = 'active'
      AND t.status NOT IN ('Resolved','Closed','Pending Approval')
  `);

  for (const row of rows) {
    const computed = computeTicketSla(row, {
      target_minutes: row.target_minutes,
      applies_business_hours: row.applies_business_hours,
    });

    const title = shortTitle(row.ticket_title, 50);
    const defLabel = `${row.def_type} "${row.def_name}"`;

    if (computed.pct >= 75 && !row.alert_at_risk_sent) {
      // ── At Risk ───────────────────────────────────────────────────────────
      await pool.query(`UPDATE ticket_slas SET alert_at_risk_sent = TRUE WHERE id = $1`, [row.id]);
      const msg = `⚠️ ${defLabel} at risk on ticket "${title}" — ${computed.pct}% elapsed`;
      const recipients = new Set(managerIds);
      if (row.assigned_to_user_id) recipients.add(row.assigned_to_user_id);
      await notifyMany([...recipients], row.ticket_id, 'sla_at_risk', msg);
    }

    if (computed.pct > 100 && !row.alert_breach_sent) {
      // ── Breached ──────────────────────────────────────────────────────────
      await pool.query(
        `UPDATE ticket_slas
         SET status = 'breached', breached_at = NOW(), alert_breach_sent = TRUE
         WHERE id = $1`,
        [row.id]
      );
      const msg = `🚨 ${defLabel} breached on ticket "${title}" — overdue by ${Math.abs(computed.remaining)} minutes`;
      const recipients = new Set(managerIds);
      if (row.assigned_to_user_id) recipients.add(row.assigned_to_user_id);
      await notifyMany([...recipients], row.ticket_id, 'sla_breached', msg);
      console.log(`[SLAMonitor] Ticket SLA #${row.id} breached (ticket #${row.ticket_id})`);
    }
  }

  // Mark ticket_slas as 'met' when their ticket gets resolved/closed
  await pool.query(`
    UPDATE ticket_slas ts
    SET    status = 'met', met_at = NOW()
    FROM   tickets t
    WHERE  ts.ticket_id = t.id
      AND  ts.status    = 'active'
      AND  t.status IN ('Resolved','Closed')
  `);
}

// ─── Main check ──────────────────────────────────────────────────────────────

async function runCheck() {
  // Refresh business hours config from DB before each check
  await refreshBusinessHoursConfig();

  const managers = await managerIds();

  await Promise.all([
    checkPrimarySlas(managers),
    checkMultiSlas(managers),
    // No-op unless VALHALLA_URL is set; a failure here must never take the SLA checks down.
    backfillRoadDistances().catch((err) => console.error('[RoadBackfill] error:', err.message)),
  ]);
}

// ─── Start ────────────────────────────────────────────────────────────────────

function start() {
  console.log('[SLAMonitor] Starting — checks every 5 minutes (primary + multi-SLA)');

  // Run once immediately so new deployments don't wait 5 minutes
  runCheck().catch((err) => console.error('[SLAMonitor] Startup check error:', err.message));

  cron.schedule('*/5 * * * *', () => {
    runCheck().catch((err) => console.error('[SLAMonitor] Check error:', err.message));
  });
}

export { start, runCheck, backfillRoadDistances, needsSlaCheck };
