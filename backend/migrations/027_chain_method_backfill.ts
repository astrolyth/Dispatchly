import type { PoolClient } from 'pg';

/**
 * Migration 027 — label the chain legs 026 left unlabelled.
 *
 * Phase 1 only ever wrote distance_method for the TRAVEL leg, so 026's
 * `chain_method = distance_method` left chain_method NULL on any row that was mid-visit (at
 * en_route, where chain_km is written) when 026 ran. Such a chain_km is summed by the mileage report
 * but can never be queued for upgrade, because the backfill's queue looks for 'haversine'.
 * It was measured by haversine; say so.
 */

export const up = async (client: PoolClient) => {
  await client.query(
    `UPDATE ticket_dispatch SET chain_method = 'haversine'
      WHERE chain_km IS NOT NULL AND chain_method IS NULL`
  );
};

// Not reversible, deliberately: which rows were NULL before is not recorded, and 026's down() drops
// chain_method altogether. A data-only label fix is safe to leave in place.
export const down = async () => {};
