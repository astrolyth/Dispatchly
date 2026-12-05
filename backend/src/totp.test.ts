import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode,
  base32Encode,
  decryptSecret,
  encryptSecret,
  generateSecret,
  totpAt,
  verifyTotp,
} from './utils/totp.ts';
import { createLimiter } from './utils/rateLimit.ts';

process.env.MFA_ENC_KEY = 'a'.repeat(64);
const RFC = base32Encode(Buffer.from('12345678901234567890'));

test('RFC 6238 SHA-1 vectors', () => {
  assert.equal(totpAt(RFC, Math.floor(59 / 30)), '287082');
  assert.equal(totpAt(RFC, Math.floor(1111111109 / 30)), '081804');
  assert.equal(totpAt(RFC, Math.floor(1234567890 / 30)), '005924');
  assert.equal(totpAt(RFC, Math.floor(2000000000 / 30)), '279037');
});

test('base32 round-trips and generateSecret is 20 random bytes', () => {
  const buf = Buffer.from('any bytes \u0000ÿ');
  assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  assert.equal(base32Decode(generateSecret()).length, 20);
  assert.notEqual(generateSecret(), generateSecret());
  assert.throws(() => base32Decode('not base32!'));
});

test('verifyTotp accepts ±1 step, rejects replay and codes two steps away', () => {
  const now = 1234567890 * 1000;
  const step = Math.floor(1234567890 / 30);
  assert.equal(verifyTotp(RFC, totpAt(RFC, step), now), step);
  assert.equal(verifyTotp(RFC, totpAt(RFC, step - 1), now), step - 1);
  assert.equal(verifyTotp(RFC, totpAt(RFC, step + 1), now), step + 1);
  assert.equal(verifyTotp(RFC, totpAt(RFC, step + 2), now), null);
  assert.equal(verifyTotp(RFC, totpAt(RFC, step), now, step), null); // already used
  assert.equal(verifyTotp(RFC, '12345', now), null);
  assert.equal(verifyTotp(RFC, 'abcdef', now), null);
});

test('encrypt/decrypt round-trip; tampered ciphertext throws', () => {
  const enc = encryptSecret('JBSWY3DPEHPK3PXP');
  assert.notEqual(enc, encryptSecret('JBSWY3DPEHPK3PXP')); // random IV
  assert.equal(decryptSecret(enc), 'JBSWY3DPEHPK3PXP');
  const [iv, tag, ct] = enc.split('.');
  const flipped = Buffer.from(ct, 'base64');
  flipped[0] ^= 1;
  assert.throws(() => decryptSecret([iv, tag, flipped.toString('base64')].join('.')));
});

test('encryptSecret refuses a missing or malformed key', () => {
  const saved = process.env.MFA_ENC_KEY;
  process.env.MFA_ENC_KEY = 'short';
  assert.throws(() => encryptSecret('x'), /MFA_ENC_KEY/);
  process.env.MFA_ENC_KEY = saved;
});

test('createLimiter blocks after the limit and reset clears it', () => {
  const l = createLimiter({ limit: 2, windowMs: 60000 });
  assert.equal(l.isBlocked('k'), false);
  l.fail('k');
  l.fail('k');
  assert.equal(l.isBlocked('k'), true);
  assert.equal(l.isBlocked('other'), false);
  l.reset('k');
  assert.equal(l.isBlocked('k'), false);
});
