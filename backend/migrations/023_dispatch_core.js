/**
 * Migration 023 — Technician dispatch core
 *
 * Adds:
 *   tickets.requires_onsite — flag that puts a ticket on the dispatch board
 *   ticket_dispatch         — one row per dispatched ticket
 *   dispatch_stamps         — append-only location trail (plain lat/lng; no PostGIS,
 *                             all distance maths is done in JavaScript)
 */

/** @param {import('pg').PoolClient} client */
exports.up = async (client) => {
  await client.query(`
    ALTER TABLE tickets ADD COLUMN requires_onsite BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await client.query(`
    CREATE INDEX idx_tickets_onsite ON tickets (requires_onsite) WHERE requires_onsite
  `);

  await client.query(`
    CREATE TABLE ticket_dispatch (
      id                     SERIAL PRIMARY KEY,
      ticket_id              INT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
      state                  TEXT NOT NULL DEFAULT 'scheduled'
                               CHECK (state IN ('scheduled','en_route','on_site','work_complete','closed','cancelled')),
      technician_user_id     INT REFERENCES users(id) ON DELETE SET NULL,
      scheduled_for          TIMESTAMPTZ,
      dispatched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      dispatched_by_user_id  INT REFERENCES users(id) ON DELETE SET NULL,
      en_route_at            TIMESTAMPTZ,
      on_site_at             TIMESTAMPTZ,
      work_complete_at       TIMESTAMPTZ,
      closed_at              TIMESTAMPTZ,

      travel_km              NUMERIC(8,2),
      travel_minutes         INT,
      prev_ticket_id         INT REFERENCES tickets(id) ON DELETE SET NULL,
      chain_km               NUMERIC(8,2),
      straight_km            NUMERIC(8,2),
      distance_method        TEXT CHECK (distance_method IN ('osrm','pgrouting','haversine')),
      distance_verified      BOOLEAN NOT NULL DEFAULT TRUE,

      work_performed         TEXT,
      root_cause             TEXT,
      recommendations        TEXT,
      follow_up_required     BOOLEAN NOT NULL DEFAULT FALSE,
      follow_up_notes        TEXT,
      customer_name          TEXT,
      customer_signed_at     TIMESTAMPTZ,
      closeout_by_user_id    INT REFERENCES users(id) ON DELETE SET NULL,

      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(
    `CREATE INDEX idx_dispatch_tech  ON ticket_dispatch (technician_user_id, state)`
  );
  await client.query(`CREATE INDEX idx_dispatch_state ON ticket_dispatch (state)`);

  await client.query(`
    CREATE TABLE dispatch_stamps (
      id                 BIGSERIAL PRIMARY KEY,
      ticket_id          INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      user_id            INT NOT NULL REFERENCES users(id),
      kind               TEXT NOT NULL CHECK (kind IN ('depart','arrive','close')),
      lat                DOUBLE PRECISION NOT NULL,
      lng                DOUBLE PRECISION NOT NULL,
      accuracy_m         REAL,
      source             TEXT NOT NULL DEFAULT 'gps' CHECK (source IN ('gps','manual','unavailable')),
      captured_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      device_captured_at TIMESTAMPTZ,
      UNIQUE (ticket_id, kind)
    )
  `);
  await client.query(
    `CREATE INDEX idx_stamps_user_time ON dispatch_stamps (user_id, captured_at DESC)`
  );
};

/** @param {import('pg').PoolClient} client */
exports.down = async (client) => {
  await client.query('DROP TABLE IF EXISTS dispatch_stamps');
  await client.query('DROP TABLE IF EXISTS ticket_dispatch');
  await client.query('DROP INDEX IF EXISTS idx_tickets_onsite');
  await client.query('ALTER TABLE tickets DROP COLUMN IF EXISTS requires_onsite');
};
