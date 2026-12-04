// Pure decision: is there any SLA alert left that could still fire for this ticket?
import { needsSlaCheck } from './services/slaMonitor.ts';
import test from 'node:test';
import assert from 'node:assert';

const t = (status = 'Open') => ({ status });

test('needsSlaCheck: nothing fired yet', () => {
  assert.strictEqual(needsSlaCheck(t(), []), true);
});
test('needsSlaCheck: only at_risk fired, breached can still fire', () => {
  assert.strictEqual(needsSlaCheck(t(), ['at_risk']), true);
});
test('needsSlaCheck: at_risk+breached fired, not Escalated, auto-escalation pending', () => {
  assert.strictEqual(needsSlaCheck(t(), ['at_risk', 'breached']), true);
});
test('needsSlaCheck: at_risk+breached fired, already Escalated, nothing left', () => {
  assert.strictEqual(needsSlaCheck(t('Escalated'), ['at_risk', 'breached']), false);
});
test('needsSlaCheck: all three fired', () => {
  assert.strictEqual(
    needsSlaCheck(t('Escalated'), ['at_risk', 'breached', 'auto_escalated']),
    false
  );
});
test('needsSlaCheck: all three fired, other status', () => {
  assert.strictEqual(
    needsSlaCheck(t('In Progress'), ['at_risk', 'breached', 'auto_escalated']),
    false
  );
});
