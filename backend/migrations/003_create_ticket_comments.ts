import type { PoolClient } from 'pg';

export const up = async (client: PoolClient) => {
  await client.query(`
    CREATE TABLE ticket_comments (
      id          SERIAL      PRIMARY KEY,
      ticket_id   INTEGER     NOT NULL
                    REFERENCES tickets (id) ON DELETE CASCADE,
      author      TEXT        NOT NULL DEFAULT 'Agent',
      body        TEXT        NOT NULL,
      is_internal BOOLEAN     NOT NULL DEFAULT FALSE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await client.query(
    'CREATE INDEX idx_comments_ticket ON ticket_comments (ticket_id)'
  );
};

export const down = async (client: PoolClient) => {
  await client.query('DROP TABLE IF EXISTS ticket_comments CASCADE');
};
