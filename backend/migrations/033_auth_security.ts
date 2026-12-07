import type { PoolClient } from 'pg';

/**
 * Migration 033 — account security.
 *   users.password_changed_at: sessions issued before it are rejected (requireAuth). Existing users get
 *     -infinity so deploying this signs nobody out; new rows default to NOW().
 *   users.mfa_*: TOTP secret (encrypted), enrolment time, last used step (replay guard), recovery hashes.
 *   users.auth_provider: 'password' or 'oidc'; only password users can reset a password.
 *   password_reset_tokens: sha256 of the emailed token, single use, short expiry.
 */

export const up = async (client: PoolClient) => {
  await client.query(`
    ALTER TABLE users
      ADD COLUMN password_changed_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
      ADD COLUMN mfa_secret_enc      TEXT,
      ADD COLUMN mfa_enabled_at      TIMESTAMPTZ,
      ADD COLUMN mfa_last_step       BIGINT,
      ADD COLUMN mfa_recovery_hashes TEXT[],
      ADD COLUMN auth_provider       TEXT NOT NULL DEFAULT 'password' CHECK (auth_provider IN ('password', 'oidc'));
    ALTER TABLE users ALTER COLUMN password_changed_at SET DEFAULT NOW();

    CREATE TABLE password_reset_tokens (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_reset_tokens_user ON password_reset_tokens (user_id);
  `);
};

export const down = async (client: PoolClient) => {
  await client.query(`
    DROP TABLE IF EXISTS password_reset_tokens;
    ALTER TABLE users
      DROP COLUMN IF EXISTS auth_provider,
      DROP COLUMN IF EXISTS mfa_recovery_hashes,
      DROP COLUMN IF EXISTS mfa_last_step,
      DROP COLUMN IF EXISTS mfa_enabled_at,
      DROP COLUMN IF EXISTS mfa_secret_enc,
      DROP COLUMN IF EXISTS password_changed_at;
  `);
};
