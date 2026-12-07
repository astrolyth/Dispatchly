import type { PoolClient } from 'pg';

export const up = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE tickets
      ADD COLUMN assignment_status TEXT NOT NULL DEFAULT 'unassigned'
        CHECK (assignment_status IN ('unassigned','pending_acceptance','accepted','declined'))
  `);
};

export const down = async (client: PoolClient) => {
  await client.query(`ALTER TABLE tickets DROP COLUMN IF EXISTS assignment_status`);
};
