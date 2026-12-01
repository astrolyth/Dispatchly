const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isValidId } = require('./middleware/idParams');

test('isValidId accepts positive int4', () => {
  for (const v of ['1', '2147483647']) assert.equal(isValidId(v), true, v);
});

test('isValidId rejects everything else', () => {
  for (const v of [
    'abc',
    '1.5',
    '-1',
    '0',
    '',
    undefined,
    '2147483648',
    '1e3',
    ' 1',
    '1; DROP TABLE tickets',
  ]) {
    assert.equal(isValidId(v), false, String(v));
  }
});
