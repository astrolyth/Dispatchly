import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTicketFileKey, resolvePath, safeDisplayName } from './services/attachmentStore.ts';

test('safeDisplayName strips paths and control characters', () => {
  assert.equal(safeDisplayName('../../etc/passwd'), 'passwd');
  assert.equal(safeDisplayName('C:\\Users\\x\\report.pdf'), 'report.pdf');
  assert.equal(safeDisplayName('a\u0000b\u001f.txt'), 'ab.txt');
  assert.equal(safeDisplayName(''), 'file');
  assert.equal(safeDisplayName('..'), 'file');
  assert.equal(safeDisplayName(`${'x'.repeat(300)}.pdf`).length, 200);
});

test('ticket file keys are random, extensionless and inside the uploads root', () => {
  const key = buildTicketFileKey(7);
  assert.match(key, /^tickets\/7\/[0-9a-f-]{36}$/);
  assert.notEqual(key, buildTicketFileKey(7));
  assert.ok(resolvePath(key));
  assert.throws(() => buildTicketFileKey(0));
});
