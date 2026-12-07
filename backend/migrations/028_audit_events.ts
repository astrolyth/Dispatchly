import type { PoolClient } from 'pg';

/**
 * Migration 028 — audit_events: ticket field history and admin/security events in one table.
 * entity_id is NULL for events with no row (a failed login for an unknown email).
 */

export const up = async (client: PoolClient) => {
  await client.query(`
    CREATE TABLE audit_events (
      id            BIGSERIAL PRIMARY KEY,
      entity_type   TEXT NOT NULL,
      entity_id     INTEGER,
      action        TEXT NOT NULL,
      field         TEXT,
      old_value     TEXT,
      new_value     TEXT,
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_name    TEXT NOT NULL,
      ip            TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_audit_entity  ON audit_events (entity_type, entity_id, created_at);
    CREATE INDEX idx_audit_created ON audit_events (created_at);
  `);
};

export const down = async (client: PoolClient) => {
  await client.query('DROP TABLE IF EXISTS audit_events');
};
