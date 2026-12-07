import type { PoolClient } from 'pg';

/**
 * Migration 031 — two-way email and watchers.
 *   email_messages: every Message-ID sent ('out') or received ('in') for a ticket, so replies thread by header.
 *   ticket_watchers: extra people (by email, linked to a user when one exists) who follow a ticket.
 *   ticket_comments.source: where a comment came from.
 */

export const up = async (client: PoolClient) => {
  await client.query(`
    CREATE TABLE email_messages (
      message_id TEXT PRIMARY KEY,
      ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      direction  TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_email_messages_ticket ON email_messages (ticket_id);

    CREATE TABLE ticket_watchers (
      id               SERIAL PRIMARY KEY,
      ticket_id        INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      user_id          INTEGER REFERENCES users(id) ON DELETE CASCADE,
      email            TEXT NOT NULL,
      added_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (ticket_id, email)
    );
    CREATE INDEX idx_ticket_watchers_user ON ticket_watchers (user_id);

    ALTER TABLE ticket_comments
      ADD COLUMN source TEXT NOT NULL DEFAULT 'portal' CHECK (source IN ('portal', 'email'));
  `);
};

export const down = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE ticket_comments DROP COLUMN IF EXISTS source;
    DROP TABLE IF EXISTS ticket_watchers;
    DROP TABLE IF EXISTS email_messages;
  `);
};
