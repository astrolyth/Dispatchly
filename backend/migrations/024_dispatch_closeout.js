/**
 * Migration 024 — Closing-call workflow
 *
 * Adds:
 *   dispatch_parts       — parts used on a visit (free text, no catalogue)
 *   dispatch_attachments — photos, signature and documents; files live on disk, keyed by storage_key
 */

/** @param {import('pg').PoolClient} client */
exports.up = async (client) => {
  await client.query(`
    CREATE TABLE dispatch_parts (
      id          SERIAL PRIMARY KEY,
      ticket_id   INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      part_name   TEXT NOT NULL,
      part_number TEXT,
      quantity    NUMERIC(10,2) NOT NULL CHECK (quantity > 0),
      unit        TEXT NOT NULL DEFAULT 'ea',
      notes       TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`CREATE INDEX idx_dispatch_parts_ticket ON dispatch_parts (ticket_id)`);

  await client.query(`
    CREATE TABLE dispatch_attachments (
      id          SERIAL PRIMARY KEY,
      ticket_id   INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL CHECK (kind IN ('photo','signature','document')),
      storage_key TEXT NOT NULL,
      mime        TEXT NOT NULL,
      bytes       INT  NOT NULL,
      caption     TEXT,
      uploaded_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`CREATE INDEX idx_dispatch_attach_ticket ON dispatch_attachments (ticket_id)`);
};

/** @param {import('pg').PoolClient} client */
exports.down = async (client) => {
  await client.query('DROP TABLE IF EXISTS dispatch_attachments');
  await client.query('DROP TABLE IF EXISTS dispatch_parts');
};
