// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
  type Listed = { id: number; mfa_enabled: boolean; mfa_secret_enc?: string };
  const before = (await api<Listed[]>(app.baseUrl, admin, 'GET', '/api/users')).json.find((u) => u.id === user.id);
  assert.equal(before?.mfa_enabled, true);
  assert.equal(before?.mfa_secret_enc, undefined); // the secret never leaves the server
  const reset = await api<Listed>(app.baseUrl, admin, 'PATCH', `/api/users/${user.id}`, { reset_mfa: true });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.mfa_enabled, false);
  assert.deepEqual((await login(user.email)).json.user?.userId, user.id); // straight in again
});

test('the MFA step token cannot be used as a session token', async () => {
  const user = await createUser({ role: 'agent' });
  await enrol(await loginAs(app.baseUrl, user));
  const mfa = cookiesOf((await login(user.email)).headers).match(/dispatchly_mfa=([^;]+)/)?.[1];
  assert.ok(mfa);
  assert.equal((await me(`dispatchly_token=${mfa}`)).status, 401);
});

// ─── Task 6.3: OIDC single sign-on, against a mock IdP ───────────────────────

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const idpKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const idpCodes = new Map<string, { nonce: string; challenge: string; email: string }>();
let idpEmail = '';
let idp: http.Server;
let issuer = '';

function signIdToken(claims: Record<string, unknown>) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), idpKeys.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

before(async () => {
  idp = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    const json = (o: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') {
      return json({ keys: [{ ...idpKeys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/authorize') {
      const code = crypto.randomBytes(8).toString('hex');
      const q = url.searchParams;
      idpCodes.set(code, { nonce: q.get('nonce') ?? '', challenge: q.get('code_challenge') ?? '', email: idpEmail });
      res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${q.get('state')}` });
      return res.end();
    }
    if (url.pathname === '/token') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        const grant = idpCodes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (!grant || b64url(crypto.createHash('sha256').update(verifier).digest()) !== grant.challenge) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        const now = Math.floor(Date.now() / 1000);
        json({
          access_token: 'at',
          token_type: 'Bearer',
          expires_in: 300,
          id_token: signIdToken({
            iss: issuer,
            aud: 'dispatchly-test',
            sub: `sub-${grant.email}`,
            email: grant.email,
            email_verified: true,
            name: 'SSO Person',
            nonce: grant.nonce,
            iat: now,
            exp: now + 300,
          }),
        });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', () => r()));
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: 'dispatchly-test',
    OIDC_CLIENT_SECRET: 'secret',
    OIDC_LABEL: 'Test IdP',
    APP_URL: 'http://app.test',
  });
});
after(() => new Promise<void>((r) => idp.close(() => r())));

// Follow start → IdP authorize → callback by hand; returns the callback response.
async function ssoLogin(email: string, tamperState = false) {
  process.env.OIDC_REDIRECT_URI = `${app.baseUrl}/api/auth/oidc/callback`; // the app's port is known only now
  idpEmail = email;
  const start = await fetch(`${app.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const oidcCookie = cookiesOf(start.headers);
  const authorize = await fetch(start.headers.get('location') ?? '', { redirect: 'manual' });
  const back = new URL(authorize.headers.get('location') ?? '');
  if (tamperState) back.searchParams.set('state', 'tampered');
  return fetch(back, { redirect: 'manual', headers: { cookie: oidcCookie } });
}

test('auth config reports SSO and password login', async () => {
  const r = await api<{ sso: boolean; ssoLabel: string; passwordLogin: boolean }>(app.baseUrl, '', 'GET', '/api/auth/config');
  assert.deepEqual(r.json, { sso: true, ssoLabel: 'Test IdP', passwordLogin: true });
});

test('SSO login for an existing user issues a session', async () => {
  const user = await createUser({ role: 'agent' });
  const cb = await ssoLogin(user.email.toUpperCase());
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), 'http://app.test/');
  const session = sessionCookie(cb.headers);
  const who = await api<{ user: { userId: number } }>(app.baseUrl, session, 'GET', '/api/auth/me');
  assert.equal(who.json.user.userId, user.id);
  const { rows } = await pool.query(`SELECT 1 FROM audit_events WHERE action = 'login' AND entity_id = $1 AND new_value = 'oidc'`, [user.id]);
  assert.equal(rows.length, 1);
});

test('tampered state → 400 and no session cookie', async () => {
  const user = await createUser({ role: 'agent' });
  const cb = await ssoLogin(user.email, true);
  assert.equal(cb.status, 400);
  assert.equal(sessionCookie(cb.headers), '');
});

test('unknown email without auto-create redirects with sso_no_account; with it, a user is created', async () => {
  const cb = await ssoLogin('stranger@idp.test');
  assert.equal(cb.headers.get('location'), 'http://app.test/login?error=sso_no_account');
  assert.equal(sessionCookie(cb.headers), '');

  process.env.OIDC_AUTO_CREATE_ROLE = 'client';
  try {
    const created = await ssoLogin('newbie@idp.test');
    assert.equal(created.status, 302);
    const { rows } = await pool.query(`SELECT role, auth_provider FROM users WHERE email = 'newbie@idp.test'`);
    assert.deepEqual(rows, [{ role: 'client', auth_provider: 'oidc' }]);
    assert.equal((await me(sessionCookie(created.headers))).status, 200);
  } finally {
    delete process.env.OIDC_AUTO_CREATE_ROLE;
  }
});

test('PASSWORD_LOGIN_ENABLED=false blocks agent password login but not admin', async () => {
  const agent = await createUser({ role: 'agent' });
  const admin = await createUser({ role: 'admin' });
  process.env.PASSWORD_LOGIN_ENABLED = 'false';
  try {
    assert.equal((await login(agent.email)).status, 403);
    assert.equal((await login(agent.email, 'wrong')).status, 401); // no hint that the account exists
    assert.equal((await login(admin.email)).status, 200);
  } finally {
    delete process.env.PASSWORD_LOGIN_ENABLED;
  }
});
