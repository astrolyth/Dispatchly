// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Transporter } from 'nodemailer';
import pool from '../src/db/pool.ts';
import { __setTransportForTests } from '../src/services/emailNotifier.ts';
import { totpAt } from '../src/utils/totp.ts';
import { api, createUser, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

// Test mailbox: the reset link is read from the last message.
const mailbox: { to: string; text: string }[] = [];
__setTransportForTests({
  sendMail: async (m: { to: string; text: string }) => {
    mailbox.push(m);
    return { messageId: `<m${mailbox.length}@test>` };
  },
} as unknown as Transporter);
const lastResetToken = () => mailbox.at(-1)?.text.match(/token=([0-9a-f]{64})/)?.[1] ?? '';

// Session checks compare whole seconds (JWT iat), so a token from the same second as a password
// change survives by design. Tests that expect an old session to die wait past that second.
const nextSecond = () => new Promise((r) => setTimeout(r, 1100));

let app: Awaited<ReturnType<typeof startTestApp>>;
before(async () => {
  await resetDb();
  app = await startTestApp();
});
after(async () => {
  await app.close();
  await pool.end();
});

async function post(path: string, body: unknown, cookie = '') {
  const res = await fetch(app.baseUrl + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}
const me = (cookie: string) => api(app.baseUrl, cookie, 'GET', '/api/auth/me');
const sessionCookie = (h: Headers) =>
  h.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('dispatchly_token=') && c.length > 17) ?? '';

test('reset flow: token works once, old session dies, no user enumeration', async () => {
  const client = await createUser({ role: 'client' });
  const oldCookie = await loginAs(app.baseUrl, client);
  await nextSecond();

  const unknown = await post('/api/auth/forgot', { email: 'nobody@x.y' });
  const sentBefore = mailbox.length;
  const known = await post('/api/auth/forgot', { email: client.email.toUpperCase() });
  assert.deepEqual([unknown.status, unknown.json], [known.status, known.json]);
  assert.equal(mailbox.length, sentBefore + 1);
  const token = lastResetToken();
  assert.ok(token);
  const { rows } = await pool.query('SELECT token_hash FROM password_reset_tokens WHERE user_id = $1', [client.id]);
  assert.notEqual(rows[0].token_hash, token); // only the hash is stored

  assert.equal((await post('/api/auth/reset', { token, password: 'short' })).status, 400);
  assert.equal((await post('/api/auth/reset', { token, password: 'newpass123' })).status, 200);
  assert.equal((await post('/api/auth/reset', { token, password: 'again12345' })).status, 400);
  assert.equal((await me(oldCookie)).status, 401);
  await loginAs(app.baseUrl, { email: client.email, password: 'newpass123' });
  const audit = await pool.query(`SELECT 1 FROM audit_events WHERE action = 'password_reset' AND entity_id = $1`, [client.id]);
  assert.equal(audit.rowCount, 1);
});

test('expired token → 400; superseded token → 400', async () => {
  const user = await createUser({ role: 'agent' });
  await post('/api/auth/forgot', { email: user.email });
  const first = lastResetToken();
  await post('/api/auth/forgot', { email: user.email });
  const second = lastResetToken();
  assert.notEqual(first, second);
  assert.equal((await post('/api/auth/reset', { token: first, password: 'newpass123' })).status, 400);

  await pool.query(`UPDATE password_reset_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1`, [user.id]);
  assert.equal((await post('/api/auth/reset', { token: second, password: 'newpass123' })).status, 400);
});

test('change-password keeps the caller signed in but kills other sessions', async () => {
  const user = await createUser({ role: 'agent' });
  const other = await loginAs(app.baseUrl, user);
  const caller = await loginAs(app.baseUrl, user);
  await nextSecond();

  const wrong = await post('/api/auth/change-password', { current_password: 'nope', new_password: 'newpass123' }, caller);
  assert.equal(wrong.status, 400);
  const ok = await post('/api/auth/change-password', { current_password: 'password123', new_password: 'newpass123' }, caller);
  assert.equal(ok.status, 200);
  const fresh = sessionCookie(ok.headers);
  assert.ok(fresh, 'a new session cookie is issued');
  assert.equal((await me(fresh)).status, 200);
  assert.equal((await me(other)).status, 401);
});

test('existing sessions survive the migration (password_changed_at = -infinity)', async () => {
  const user = await createUser({ role: 'agent' });
  const cookie = await loginAs(app.baseUrl, user);
  await pool.query(`UPDATE users SET password_changed_at = '-infinity' WHERE id = $1`, [user.id]);
  assert.equal((await me(cookie)).status, 200);
});

test('forgot is rate limited per IP', async () => {
  let status = 200;
  for (let i = 0; i < 6 && status !== 429; i++) status = (await post('/api/auth/forgot', { email: 'x@y.z' })).status;
  assert.equal(status, 429);
});

// ─── Task 6.2: TOTP MFA ──────────────────────────────────────────────────────

process.env.MFA_ENC_KEY = 'b'.repeat(64);
const step = () => Math.floor(Date.now() / 30000);
const cookiesOf = (h: Headers) =>
  h.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
const login = (email: string, password = 'password123') => post('/api/auth/login', { email, password });

async function enrol(cookie: string) {
  const s = await post('/api/auth/mfa/setup', {}, cookie);
  assert.equal(s.status, 200);
  assert.match(s.json.otpauthUrl, /^otpauth:\/\/totp\/Dispatchly:.+issuer=Dispatchly/);
  const e = await post('/api/auth/mfa/enable', { code: totpAt(s.json.secret, step()) }, cookie);
  assert.equal(e.status, 200);
  return { secret: s.json.secret as string, recoveryCodes: e.json.recoveryCodes as string[], enableHeaders: e.headers };
}

test('enrolled user: the password alone gives no session; a code does, once', async () => {
  const user = await createUser({ role: 'agent' });
  const { secret } = await enrol(await loginAs(app.baseUrl, user));

  const r = await login(user.email);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { mfaRequired: true });
  const mfaCookie = cookiesOf(r.headers);
  assert.ok(!mfaCookie.includes('dispatchly_token='));
  assert.equal((await me(mfaCookie)).status, 401);

  assert.equal((await post('/api/auth/mfa/verify', { code: '000000' }, mfaCookie)).status, 400);
  const code = totpAt(secret, step() + 1);
  const v = await post('/api/auth/mfa/verify', { code }, mfaCookie);
  assert.equal(v.status, 200);
  assert.equal((await me(sessionCookie(v.headers))).status, 200);

  // The same code cannot be used again
  const again = await login(user.email);
  assert.equal((await post('/api/auth/mfa/verify', { code }, cookiesOf(again.headers))).status, 400);
});

test('wrong code ×5 → 429 on the 6th', async () => {
  const user = await createUser({ role: 'agent' });
  await enrol(await loginAs(app.baseUrl, user));
  const mfaCookie = cookiesOf((await login(user.email)).headers);
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/mfa/verify', { code: '000000' }, mfaCookie)).status, 400);
  assert.equal((await post('/api/auth/mfa/verify', { code: '000000' }, mfaCookie)).status, 429);
});

test('a recovery code works once', async () => {
  const user = await createUser({ role: 'agent' });
  const { recoveryCodes } = await enrol(await loginAs(app.baseUrl, user));
  assert.equal(recoveryCodes.length, 8);
  assert.ok(recoveryCodes.every((c) => /^[a-z0-9]{10}$/.test(c)));
  const first = await post('/api/auth/mfa/verify', { code: recoveryCodes[0] }, cookiesOf((await login(user.email)).headers));
  assert.equal(first.status, 200);
  const reuse = await post('/api/auth/mfa/verify', { code: recoveryCodes[0] }, cookiesOf((await login(user.email)).headers));
  assert.equal(reuse.status, 400);
  const { rows } = await pool.query('SELECT cardinality(mfa_recovery_hashes) AS n FROM users WHERE id = $1', [user.id]);
  assert.equal(rows[0].n, 7);
});

test('MFA_REQUIRED_ROLES: an unenrolled admin must enrol before getting a session', async () => {
  process.env.MFA_REQUIRED_ROLES = 'admin';
  try {
    const admin = await createUser({ role: 'admin' });
    const r = await login(admin.email);
    assert.deepEqual(r.json, { mfaSetupRequired: true });
    const setupCookie = cookiesOf(r.headers);
    assert.equal((await me(setupCookie)).status, 401);
    const { enableHeaders } = await enrol(setupCookie);
    assert.equal((await me(sessionCookie(enableHeaders))).status, 200);
  } finally {
    delete process.env.MFA_REQUIRED_ROLES;
  }
});

test('disable needs the password and a code; an admin can reset MFA', async () => {
  const user = await createUser({ role: 'agent' });
  const cookie = await loginAs(app.baseUrl, user);
  const { secret } = await enrol(cookie);
  assert.equal((await post('/api/auth/mfa/disable', { password: 'wrong', code: totpAt(secret, step() + 1) }, cookie)).status, 400);
  assert.equal((await post('/api/auth/mfa/disable', { password: 'password123', code: totpAt(secret, step() + 1) }, cookie)).status, 200);
  const status = await api<{ enabled: boolean }>(app.baseUrl, cookie, 'GET', '/api/auth/mfa');
  assert.equal(status.json.enabled, false);

  await enrol(cookie);
  const admin = await loginAs(app.baseUrl, await createUser({ role: 'admin' }));
  assert.equal((await api(app.baseUrl, admin, 'PATCH', `/api/users/${user.id}`, { reset_mfa: true })).status, 200);
  assert.deepEqual((await login(user.email)).json.user?.userId, user.id); // straight in again
});

test('the MFA step token cannot be used as a session token', async () => {
  const user = await createUser({ role: 'agent' });
  await enrol(await loginAs(app.baseUrl, user));
  const mfa = cookiesOf((await login(user.email)).headers).match(/dispatchly_mfa=([^;]+)/)?.[1];
  assert.ok(mfa);
  assert.equal((await me(`dispatchly_token=${mfa}`)).status, 401);
});
