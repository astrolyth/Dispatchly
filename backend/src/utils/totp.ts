// TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30 s steps) for authenticator apps, with the secret
// encrypted at rest (AES-256-GCM, key MFA_ENC_KEY). node:crypto only; RFC vectors pin it (totp.test.ts).
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

function base32Encode(buf: Buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str: string) {
  const clean = str.replace(/[\s=]/g, '').toUpperCase();
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** 20 random bytes, base32 — what authenticator apps expect. */
const generateSecret = () => base32Encode(crypto.randomBytes(20));

/** The 6-digit code for a time step (seconds / 30). */
function totpAt(secretB32: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', base32Decode(secretB32)).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  const n = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(n % 1_000_000).padStart(6, '0');
}

/**
 * The step `code` matches within one step of now (clock drift), or null. Steps at or before
 * `lastStep` are refused, so a code that has been used cannot be replayed.
 */
function verifyTotp(secretB32: string, code: string, nowMs = Date.now(), lastStep: number | null = null) {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(nowMs / 1000 / STEP_SECONDS);
  for (const step of [now - 1, now, now + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secretB32, step)), Buffer.from(code))) return step;
  }
  return null;
}

function encKey() {
  const hex = process.env.MFA_ENC_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('MFA_ENC_KEY must be 64 hex characters (e.g. `openssl rand -hex 32`)');
  }
  return Buffer.from(hex, 'hex');
}

/** AES-256-GCM: "base64(iv).base64(tag).base64(ciphertext)". */
function encryptSecret(plain: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

/** Throws if the value was tampered with or the key is wrong. */
function decryptSecret(enc: string) {
  const [iv, tag, ct] = enc.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export { base32Encode, base32Decode, generateSecret, totpAt, verifyTotp, encryptSecret, decryptSecret };
