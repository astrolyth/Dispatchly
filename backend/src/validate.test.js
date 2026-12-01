const test = require('node:test');
const assert = require('node:assert/strict');
const { validate } = require('./middleware/validate');

function run(fields, body) {
  let status;
  let json;
  let called = false;
  const res = {
    status: (s) => {
      status = s;
      return {
        json: (j) => {
          json = j;
        },
      };
    },
  };
  validate(fields)({ body }, res, () => {
    called = true;
  });
  return { status, json, called };
}

test('validate: false, 0 and text count as present', () => {
  const r = run(['a', 'b', 'c'], { a: false, b: 0, c: 'text' });
  assert.equal(r.called, true);
});

test('validate: undefined, null and empty string count as missing', () => {
  for (const v of [undefined, null, '']) {
    const r = run(['a'], { a: v });
    assert.equal(r.status, 400);
    assert.equal(r.called, false);
  }
});

test('validate: names every missing field', () => {
  const r = run(['a', 'b', 'c'], { a: 'x', b: '', c: null });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /b, c$/);
});
