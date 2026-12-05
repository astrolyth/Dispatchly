// OIDC single sign-on (Entra ID, Okta, Google, Keycloak…) with openid-client: authorization code + PKCE.
// MFA is skipped for SSO logins: the identity provider owns the second factor.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import * as oidc from 'openid-client';
import pool from '../db/pool.ts';
import { ROLES } from '../config/constants.ts';
import { JWT_SECRET } from '../middleware/auth.ts';
import { recordAudit } from '../services/audit.ts';
import { APP_URL } from '../services/emailNotifier.ts';
import { issueSession } from './authController.ts';
import type { Handler, UserRow } from '../types.ts';

const OIDC_COOKIE = 'dispatchly_oidc';
// Own key, so this cookie can never pass as a session (requireAuth) or an MFA step token.
const OIDC_KEY = `${JWT_SECRET}:oidc-flow`;
const FLOW_MINUTES = 10;

const env = () => ({
  issuer: process.env.OIDC_ISSUER ?? '',
  clientId: process.env.OIDC_CLIENT_ID ?? '',
  clientSecret: process.env.OIDC_CLIENT_SECRET ?? '',
  redirectUri: process.env.OIDC_REDIRECT_URI ?? '',
  label: process.env.OIDC_LABEL || 'SSO',
  autoCreateRole: process.env.OIDC_AUTO_CREATE_ROLE ?? '',
});
const ssoEnabled = () => !!(env().issuer && env().clientId);
const appUrl = () => process.env.APP_URL || APP_URL;

// Discovery once per issuer/client; a failure is not cached, so the next login retries.
let cached: { key: string; config: Promise<oidc.Configuration> } | null = null;
function getConfig() {
  const e = env();
  const key = `${e.issuer}|${e.clientId}`;
  if (cached?.key !== key) {
    // http:// issuers are for local IdPs and tests only; real IdPs are https.
    const options = e.issuer.startsWith('http://') ? { execute: [oidc.allowInsecureRequests] } : undefined;
    const config = oidc.discovery(new URL(e.issuer), e.clientId, e.clientSecret, undefined, options);
    config.catch(() => {
      if (cached?.key === key) cached = null;
    });
    cached = { key, config };
  }
  return cached.config;
}

const cookieOpts = () => ({
  httpOnly: true,
  sameSite: 'lax' as const, // sent on the IdP's top-level redirect back to the callback
  secure: process.env.COOKIE_SECURE !== undefined ? process.env.COOKIE_SECURE === 'true' : process.env.NODE_ENV === 'production',
  path: '/api/auth/oidc',
});

/** GET /api/auth/config — what the login page should offer. */
const authConfig: Handler = (_req, res) => {
  res.json({ sso: ssoEnabled(), ssoLabel: env().label, passwordLogin: process.env.PASSWORD_LOGIN_ENABLED !== 'false' });
};

/** GET /api/auth/oidc/start — redirect to the IdP with PKCE (S256), state and nonce. */
const oidcStart: Handler = async (_req, res, next) => {
  try {
    if (!ssoEnabled()) return res.status(404).json({ error: 'Single sign-on is not configured' });
    const config = await getConfig();
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const flow = jwt.sign({ verifier, state, nonce }, OIDC_KEY, { expiresIn: `${FLOW_MINUTES}m` });
    res.cookie(OIDC_COOKIE, flow, { ...cookieOpts(), maxAge: FLOW_MINUTES * 60 * 1000 });
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: env().redirectUri,
      scope: 'openid email profile',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    res.redirect(302, url.href);
  } catch (err) {
    next(err);
  }
};

/** GET /api/auth/oidc/callback — check state/nonce/PKCE, find (or create) the user, sign them in. */
const oidcCallback: Handler = async (req, res, next) => {
  try {
    let flow: { verifier: string; state: string; nonce: string };
    try {
      flow = jwt.verify(req.cookies?.[OIDC_COOKIE] ?? '', OIDC_KEY) as typeof flow;
    } catch {
      return res.status(400).json({ error: 'Sign-in session expired — start again' });
    }
    res.clearCookie(OIDC_COOKIE, { path: cookieOpts().path });

    // redirect_uri comes from the configured URL (proxies may change host/port), the query from the IdP.
    const currentUrl = new URL(env().redirectUri);
    currentUrl.search = new URL(req.originalUrl, currentUrl).search;
    let claims: oidc.IDToken | undefined;
    try {
      const tokens = await oidc.authorizationCodeGrant(await getConfig(), currentUrl, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (err) {
      console.error('[OIDC] callback rejected:', (err as Error).message);
      return res.status(400).json({ error: 'Single sign-on failed' });
    }

    const email = typeof claims?.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!email || claims?.email_verified === false) return res.redirect(302, `${appUrl()}/login?error=sso_no_email`);

    let {
      rows: [user],
    } = await pool.query<UserRow>('SELECT * FROM users WHERE lower(email) = $1 AND is_active', [email]);
    const role = env().autoCreateRole;
    if (!user && (ROLES as readonly string[]).includes(role)) {
      // Random hash: an SSO-created account has no usable password.
      const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      const name = typeof claims?.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 200) : email;
      ({
        rows: [user],
      } = await pool.query<UserRow>(
        `INSERT INTO users (email, password_hash, name, role, auth_provider) VALUES ($1, $2, $3, $4, 'oidc') RETURNING *`,
        [email, unusable, name, role]
      ));
      await recordAudit(pool, {
        entityType: 'user',
        entityId: user.id,
        action: 'user_created',
        actor: { name: 'System (SSO)' },
        changes: [{ field: 'role', old: null, new: role }],
      });
    }
    if (!user) return res.redirect(302, `${appUrl()}/login?error=sso_no_account`);

    issueSession(res, user);
    await recordAudit(pool, {
      entityType: 'user',
      entityId: user.id,
      action: 'login',
      actor: { userId: user.id, name: user.name },
      ip: req.ip,
      changes: [{ field: 'method', old: null, new: 'oidc' }],
    });
    res.redirect(302, `${appUrl()}/`);
  } catch (err) {
    next(err);
  }
};

export { authConfig, oidcStart, oidcCallback };
