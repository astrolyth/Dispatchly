import type { PoolClient } from 'pg';

/**
 * Migration 029 — waiting states that pause the SLA clock.
 *   tickets.status gains 'Pending Customer' and 'On Hold'.
 *   tickets.sla_paused_at is set while paused; sla_paused_minutes holds clock minutes spent in past pauses.
 *   ticket_slas reuses paused_at and gains paused_minutes.
 * Tickets already Resolved/Closed count as paused from when they were resolved, so a reopen resumes the clock.
 */

const STATUSES = ['New', 'In Progress', 'Escalated', 'Resolved', 'Closed', 'Pending Approval'];
const check = (list: string[]) => list.map((s) => `'${s}'`).join(',');

export const up = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_status_check;
    ALTER TABLE tickets ADD CONSTRAINT tickets_status_check
      CHECK (status IN (${check([...STATUSES, 'Pending Customer', 'On Hold'])}));
    ALTER TABLE tickets
      ADD COLUMN sla_paused_at      TIMESTAMPTZ,
      ADD COLUMN sla_paused_minutes INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ticket_slas ADD COLUMN paused_minutes INTEGER NOT NULL DEFAULT 0;
    UPDATE tickets SET sla_paused_at = COALESCE(resolved_at, closed_at, updated_at)
      WHERE status IN ('Resolved', 'Closed');
  `);
};

export const down = async (client: PoolClient) => {
  await client.query(`
    UPDATE tickets SET status = 'In Progress' WHERE status IN ('Pending Customer', 'On Hold');
    ALTER TABLE ticket_slas DROP COLUMN IF EXISTS paused_minutes;
    ALTER TABLE tickets DROP COLUMN IF EXISTS sla_paused_minutes, DROP COLUMN IF EXISTS sla_paused_at;
    ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_status_check;
    ALTER TABLE tickets ADD CONSTRAINT tickets_status_check CHECK (status IN (${check(STATUSES)}));
  `);
};
