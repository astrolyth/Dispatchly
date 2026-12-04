import type { PoolClient } from 'pg';

/**
 * Migration 030 — files attached to tickets (any type; dispatch photos stay in dispatch_attachments).
 * storage_key points into backend/uploads (attachmentStore); original_name is display-only.
 */

export const up = async (client: PoolClient) => {
  await client.query(`
    CREATE TABLE ticket_attachments (
      id                  SERIAL PRIMARY KEY,
      ticket_id           INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      comment_id          INTEGER REFERENCES ticket_comments(id) ON DELETE SET NULL,
      uploaded_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      uploaded_by_name    TEXT NOT NULL,
      original_name       TEXT NOT NULL,
      storage_key         TEXT NOT NULL UNIQUE,
      mime_type           TEXT NOT NULL,
      size_bytes          INTEGER NOT NULL CHECK (size_bytes > 0),
      is_internal         BOOLEAN NOT NULL DEFAULT FALSE,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_ticket_attachments_ticket ON ticket_attachments (ticket_id, created_at);
  `);
};

// Rows only; files under uploads/tickets are left on disk for an operator to remove.
export const down = async (client: PoolClient) => {
  await client.query('DROP TABLE IF EXISTS ticket_attachments');
};
