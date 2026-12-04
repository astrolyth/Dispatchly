// Integration test kit. env.ts must stay the first import (see its header); a side-effect
// import so import sorting cannot move it below src/db/pool.ts.
import './env.ts';
import bcrypt from 'bcryptjs';
import type { AddressInfo } from 'node:net';
import { Client, DatabaseError } from 'pg';
import { createApp } from '../src/app.ts';
import { migrateUp } from '../src/db/migrate.ts';
import pool from '../src/db/pool.ts';
import type { Role, TicketRow, UserRow } from '../src/types.ts';
import { TEST_DB } from './env.ts';

// Fail at load, before any query, if pool.ts was imported ahead of env.ts and points at another DB.
if (pool.options.database !== TEST_DB) {
  throw new Error(`testkit refused: pool targets "${pool.options.database}", expected "${TEST_DB}"`);
}

let seq = 0;

async function ensureDatabase() {
  const admin = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: 'postgres',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
  });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${TEST_DB}"`);
  } finally {
    await admin.end();
  }
}

async function resetDb() {
  await ensureDatabase();
  const { rows: [{ db }] } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (db !== TEST_DB) throw new Error(`resetDb refused: connected to "${db}", expected "${TEST_DB}"`);
  const reset = 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;';
  try {
    await pool.query(reset);
  } catch (err) {
    // The previous test's un-awaited background INSERTs can deadlock the DROP (40P01); retry once.
    if (!(err instanceof DatabaseError && err.code === '40P01')) throw err;
    await new Promise((resolve) => setTimeout(resolve, 200));
    await pool.query(reset);
  }
  await migrateUp(pool);
}

async function startTestApp() {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  // listen(0) on a TCP port: address() is an AddressInfo once 'listening' has fired.
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

type TestUser = UserRow & { password: string };

async function createUser({
  role,
  email,
  password = 'password123',
  name,
}: { role?: Role; email?: string; password?: string; name?: string } = {}): Promise<TestUser> {
  const n = ++seq;
  const hash = await bcrypt.hash(password, 4);
  const { rows: [user] } = await pool.query<UserRow>(
    'INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4) RETURNING *',
    [email || `user${n}-${Date.now()}@test.local`, hash, name || `Test ${role} ${n}`, role],
  );
  return { ...user, password };
}

async function loginAs(baseUrl: string, user: Pick<TestUser, 'email' | 'password'>) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: user.password || 'password123' }),
  });
  if (res.status !== 200) throw new Error(`loginAs failed: ${res.status} ${await res.text()}`);
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

/** T is the expected response JSON shape; tests assert on it at runtime. */
async function api<T = unknown>(baseUrl: string, cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(cookie && { Cookie: cookie }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body: leave json null
  }
  // JSON response boundary: the caller names the shape it asserts on.
  return { status: res.status, json: json as T, headers: res.headers };
}

async function insertTicket(fields: Partial<TicketRow> = {}) {
  const row = { requester_name: 'Test Requester', title: 'Test ticket', description: 'Test description', ...fields };
  const cols = Object.keys(row);
  const { rows: [ticket] } = await pool.query<TicketRow>(
    `INSERT INTO tickets (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    Object.values(row),
  );
  return ticket;
}

export { api, createUser, insertTicket, loginAs, resetDb, startTestApp };
