/**
 * Pure-pg migration runner.
 *
 * Usage:
 *   npm run migrate[:down|:status]            — dev, via tsx (src/db/migrate.ts)
 *   node dist/src/db/migrate.js up|down|status — compiled (production / Docker)
 */

import 'dotenv/config';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');
// '.ts' under tsx (src/), '.js' when compiled (dist/) — migrations sit beside the runner either way.
const EXT = path.extname(import.meta.filename);

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface Migration {
  up(client: PoolClient): Promise<void>;
  down(client: PoolClient): Promise<void>;
}

async function ensureMigrationsTable(client: PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         SERIAL PRIMARY KEY,
      name       TEXT        NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

// schema_migrations rows were written when migrations were .js files; keep those names so
// existing databases stay "applied" after the .ts rename (identity mapping when compiled).
function getMigrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(EXT))
    .map((f) => `${path.basename(f, EXT)}.js`)
    .sort(); // alphabetical = chronological given 001_, 002_, … prefix
}

const loadMigration = (name: string): Promise<Migration> =>
  import(pathToFileURL(path.join(MIGRATIONS_DIR, `${path.basename(name, '.js')}${EXT}`)).href);

async function getAppliedMigrations(client: PoolClient) {
  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name ASC');
  return rows.map((r) => r.name);
}

// ─── Commands ────────────────────────────────────────────────────────────────

async function migrateUp(pool: Pool) {
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const files = getMigrationFiles();
    const applied = await getAppliedMigrations(client);
    const pending = files.filter((f) => !applied.includes(f));

    if (pending.length === 0) {
      console.log('✓ Nothing to migrate — already up to date.');
      return 0;
    }

    for (const file of pending) {
      const migration = await loadMigration(file);
      console.log(`  Applying: ${file}`);
      await client.query('BEGIN');
      try {
        await migration.up(client);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`  ✓ Applied: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`  ✗ Failed:  ${file}\n`, (err as Error).message);
        throw err;
      }
    }
    console.log(`\nDone — ${pending.length} migration(s) applied.`);
    return pending.length;
  } finally {
    client.release();
  }
}

async function migrateDown(pool: Pool) {
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);

    if (applied.length === 0) {
      console.log('Nothing to roll back.');
      return;
    }

    const last = applied[applied.length - 1];
    const migration = await loadMigration(last);

    console.log(`  Rolling back: ${last}`);
    await client.query('BEGIN');
    try {
      await migration.down(client);
      await client.query('DELETE FROM schema_migrations WHERE name = $1', [last]);
      await client.query('COMMIT');
      console.log(`  ✓ Rolled back: ${last}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`  ✗ Failed: ${last}\n`, (err as Error).message);
      throw err;
    }
  } finally {
    client.release();
  }
}

async function migrateStatus(pool: Pool) {
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const files = getMigrationFiles();
    const applied = new Set(await getAppliedMigrations(client));

    console.log('\nMigration status:');
    console.log('─'.repeat(50));
    for (const file of files) {
      const mark = applied.has(file) ? '✓ applied ' : '○ pending ';
      console.log(`  ${mark}  ${file}`);
    }
    console.log('─'.repeat(50));
    console.log(`  ${applied.size} applied, ${files.length - applied.size} pending\n`);
  } finally {
    client.release();
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export { migrateUp };

if (import.meta.main) {
  const command = process.argv[2] || 'up';
  const commands: Record<string, (pool: Pool) => Promise<unknown>> = {
    up: migrateUp,
    down: migrateDown,
    status: migrateStatus,
  };

  if (!commands[command]) {
    console.error(`Unknown command: ${command}. Use: up | down | status`);
    process.exit(1);
  }

  // Standalone pool for the CLI — closed after run
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'dispatchly',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
  });

  commands[command](pool)
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err.message);
      pool.end().finally(() => process.exit(1));
    });
}
