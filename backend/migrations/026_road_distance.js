/**
 * Migration 026 — open-source road distances (Phase 3).
 * - road_distance_cache: one road distance per rounded (4 dp) coordinate pair.
 * - ticket_dispatch.distance_method is split into travel_method / chain_method (backfilled first).
 * - travel_route_minutes is the engine's ESTIMATE; travel_minutes stays the MEASURED depart->arrive time.
 */

const METHODS = `'haversine', 'valhalla', 'osrm', 'pgrouting'`;

/** @param {import('pg').PoolClient} client */
exports.up = async (client) => {
  await client.query(`
    CREATE TABLE road_distance_cache (
      id           BIGSERIAL PRIMARY KEY,
      from_lat     NUMERIC(8,4) NOT NULL,
      from_lng     NUMERIC(9,4) NOT NULL,
      to_lat       NUMERIC(8,4) NOT NULL,
      to_lng       NUMERIC(9,4) NOT NULL,
      km           NUMERIC(8,2) NOT NULL,
      minutes      INTEGER,
      engine       TEXT NOT NULL,
      data_vintage DATE,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (from_lat, from_lng, to_lat, to_lng)
    )
  `);
  await client.query(`
    ALTER TABLE ticket_dispatch
      ADD COLUMN travel_method TEXT CHECK (travel_method IN (${METHODS})),
      ADD COLUMN chain_method TEXT CHECK (chain_method IN (${METHODS})),
      ADD COLUMN travel_route_minutes INTEGER,
      ADD COLUMN chain_straight_km NUMERIC(8,2),
      ADD COLUMN road_distance_attempts INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN road_distance_tried_at TIMESTAMPTZ
  `);
  await client.query(
    `UPDATE ticket_dispatch SET travel_method = distance_method, chain_method = distance_method`
  );
  await client.query(
    'ALTER TABLE ticket_dispatch DROP CONSTRAINT ticket_dispatch_distance_method_check'
  );
  await client.query('ALTER TABLE ticket_dispatch DROP COLUMN distance_method');
};

/** @param {import('pg').PoolClient} client */
exports.down = async (client) => {
  await client.query(`
    ALTER TABLE ticket_dispatch
      ADD COLUMN distance_method TEXT,
      ADD CONSTRAINT ticket_dispatch_distance_method_check
        CHECK (distance_method = ANY (ARRAY['osrm','pgrouting','haversine']))
  `);
  // Pre-026 there was ONE method column, and Phase 1 only ever wrote it for the travel leg, so the
  // travel label is the one that maps back. chain_method is DROPPED, not merged: rolling back loses
  // which chain legs had been upgraded, and they would be re-measured if 026 is re-applied.
  // valhalla is new in this migration and has no pre-026 equivalent; map it to haversine.
  await client.query(
    `UPDATE ticket_dispatch SET distance_method = CASE WHEN travel_method = 'valhalla' THEN 'haversine' ELSE travel_method END`
  );
  await client.query(`
    ALTER TABLE ticket_dispatch
      DROP COLUMN travel_method,
      DROP COLUMN chain_method,
      DROP COLUMN travel_route_minutes,
      DROP COLUMN chain_straight_km,
      DROP COLUMN road_distance_attempts,
      DROP COLUMN road_distance_tried_at
  `);
  await client.query('DROP TABLE road_distance_cache');
};
