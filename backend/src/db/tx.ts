import type { PoolClient } from 'pg';
import pool from './pool.ts';

/**
 * Run fn(client) inside BEGIN/COMMIT on one pooled connection; ROLLBACK on any error.
 */
async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export { withTransaction };
