import type { Request, Response } from 'express';
import { validate } from './middleware/validate.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

function run(fields: string[], body: Record<string, unknown>) {
  let status: number | undefined;
  let json: { error: string } | undefined;
  let called = false;
  const res = {
    status: (s: number) => {
      status = s;
      return {
        json: (j: { error: string }) => {
          json = j;
        },
      };
    },
  };
  // Only the members validate() touches are stubbed.
  validate(fields)({ body } as Request, res as unknown as Response, () => {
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
  assert.match(r.json?.error ?? '', /b, c$/);
});
