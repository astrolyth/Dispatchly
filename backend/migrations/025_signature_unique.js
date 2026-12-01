/**
 * Migration 025 — one signature per ticket, enforced by the database.
 * Fails loudly (rather than silently dedupes) if a ticket already has two signature rows.
 */

/** @param {import('pg').PoolClient} client */
exports.up = async (client) => {
  await client.query(
    `CREATE UNIQUE INDEX uq_dispatch_attach_signature ON dispatch_attachments (ticket_id) WHERE kind = 'signature'`
  );
};

/** @param {import('pg').PoolClient} client */
exports.down = async (client) => {
  await client.query('DROP INDEX IF EXISTS uq_dispatch_attach_signature');
};
