import type { PoolClient } from 'pg';

export const up = async (client: PoolClient) => {
  await client.query(`
    CREATE TABLE escalations (
      id                 SERIAL      PRIMARY KEY,
      ticket_id          INTEGER     NOT NULL
                           REFERENCES tickets (id) ON DELETE CASCADE,
      reason             TEXT        NOT NULL,
      escalated_to_team  TEXT,
      escalated_by       TEXT        NOT NULL DEFAULT 'Tier 1 Agent',
      escalated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await client.query(
    'CREATE INDEX idx_escalations_ticket ON escalations (ticket_id)'
  );
};

export const down = async (client: PoolClient) => {
  await client.query('DROP TABLE IF EXISTS escalations CASCADE');
};
