import type { PoolClient } from 'pg';

export const up = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE tickets
      ADD COLUMN kb_article_id INTEGER
        REFERENCES kb_articles (id) ON DELETE SET NULL
  `);
};

export const down = async (client: PoolClient) => {
  await client.query('ALTER TABLE tickets DROP COLUMN IF EXISTS kb_article_id');
};
