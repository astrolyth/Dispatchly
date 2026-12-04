// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pool from '../src/db/pool.ts';
import { resetDb, startTestApp, createUser } from '../testkit/index.ts';

const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatchly-dist-'));
fs.writeFileSync(path.join(dist, 'index.html'), '<html><body>SPA-SHELL</body></html>');
process.env.FRONTEND_DIST = dist; // read by createApp(), so set before startTestApp()

after(async () => {
  fs.rmSync(dist, { recursive: true, force: true });
  await pool.end();
});

test('unknown /api path returns API 404 JSON, SPA path serves index.html', async () => {
  await resetDb();
  const app = await startTestApp();
  try {
    const api404 = await fetch(`${app.baseUrl}/api/does-not-exist`);
    assert.equal(api404.status, 404);
    assert.match(api404.headers.get('content-type') ?? '', /json/);
    assert.deepEqual(await api404.json(), { error: 'Not found' });
    const spa = await fetch(`${app.baseUrl}/tickets/12`);
    assert.equal(spa.status, 200);
    assert.match(await spa.text(), /SPA-SHELL/);
  } finally {
    await app.close();
  }
});

test('COOKIE_SECURE=false with NODE_ENV=production sets a non-Secure session cookie', async () => {
  const saved = { n: process.env.NODE_ENV, c: process.env.COOKIE_SECURE };
  process.env.NODE_ENV = 'production';
  process.env.COOKIE_SECURE = 'false';
  const app = await startTestApp(); // cookie options are read per login, so no reload needed
  try {
    const user = await createUser({ role: 'agent' });
    const res = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: user.password }),
    });
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie();
    assert.ok(cookies.length > 0);
    for (const c of cookies) assert.doesNotMatch(c, /;\s*Secure/i);
  } finally {
    await app.close();
    process.env.NODE_ENV = saved.n ?? '';
    if (saved.n === undefined) delete process.env.NODE_ENV;
    if (saved.c === undefined) delete process.env.COOKIE_SECURE; else process.env.COOKIE_SECURE = saved.c;
  }
});
