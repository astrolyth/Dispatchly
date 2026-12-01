const { test } = require('node:test');
const assert = require('node:assert/strict');
const { secretsMatch } = require('./controllers/emailController');

test('secretsMatch: equal strings match, same-length and different-length do not', () => {
  assert.equal(secretsMatch('s3cret', 's3cret'), true);
  assert.equal(secretsMatch('s3creX', 's3cret'), false);
  assert.equal(secretsMatch('short', 's3cret'), false);
});

test('secretsMatch: non-strings are rejected without throwing', () => {
  for (const v of [undefined, null, 123456, { a: 1 }, ['s3cret']]) {
    assert.equal(secretsMatch(v, 's3cret'), false, JSON.stringify(v));
  }
});
