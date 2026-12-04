import type { PoolClient } from 'pg';

/**
 * Migration 032 — full-text ticket search and saved views.
 *   tickets.search_vector: title (weight A) and description (B) stemmed in English; requester name and
 *   email unstemmed ('simple'). Generated, so every write keeps it current. GIN-indexed.
 *   saved_views: a user's (or shared) ticket-list filters, in the same keys as GET /api/tickets.
 */

export const up = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE tickets ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
      setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
      to_tsvector('simple', coalesce(requester_name, '') || ' ' || coalesce(requester_email, ''))
    ) STORED;
    CREATE INDEX idx_tickets_search ON tickets USING GIN (search_vector);

    CREATE TABLE saved_views (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
      filters    JSONB NOT NULL,
      is_shared  BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_saved_views_user ON saved_views (user_id);
  `);
};

export const down = async (client: PoolClient) => {
  await client.query(`
    DROP TABLE IF EXISTS saved_views;
    DROP INDEX IF EXISTS idx_tickets_search;
    ALTER TABLE tickets DROP COLUMN IF EXISTS search_vector;
  `);
};
