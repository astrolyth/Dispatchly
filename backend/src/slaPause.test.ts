import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSla, computeTicketSla } from './utils/sla.ts';

const cfg = { startHour: 9, endHour: 17, workDays: [1, 2, 3, 4, 5], timezone: 'UTC' };

test('24/7 clock: paused span is excluded', () => {
  const t = { priority: 'P1' as const, status: 'In Progress' as const, sla_minutes: 60,
    created_at: '2026-11-23T10:00:00Z', sla_paused_at: null, sla_paused_minutes: 30 };
  const s = computeSla(t, cfg, new Date('2026-11-23T10:50:00Z'));
  assert.equal(s.elapsedMinutes, 20);
  assert.equal(s.minutesRemaining, 40);
});

test('while paused, remaining time is frozen', () => {
  const t = { priority: 'P1' as const, status: 'Pending Customer' as const, sla_minutes: 60,
    created_at: '2026-11-23T10:00:00Z', sla_paused_at: '2026-11-23T10:10:00Z', sla_paused_minutes: 0 };
  const s = computeSla(t, cfg, new Date('2026-11-24T10:00:00Z'));
  assert.equal(s.minutesRemaining, 50);
  assert.equal(s.status, 'On Track');
  assert.ok(s.minutesRemaining !== null && s.isPaused);
  assert.equal(s.pauseReason, 'Pending Customer');
});

test('business clock: weekend pause then resume keeps remaining unchanged', () => {
  // P3 created Fri 2026-11-20 16:00Z, paused Fri 16:30Z, resumed Mon 09:00Z
  // → paused business minutes = 30 (Fri 16:30–17:00); at Mon 09:30Z elapsed = 30 + 30 = 60
  const t = { priority: 'P3' as const, status: 'In Progress' as const, sla_minutes: 480,
    created_at: '2026-11-20T16:00:00Z', sla_paused_at: null, sla_paused_minutes: 30 };
  assert.equal(computeSla(t, cfg, new Date('2026-11-23T09:30:00Z')).elapsedMinutes, 60);
});

test('multi-SLA rows: paused span excluded, frozen while paused', () => {
  const def = { target_minutes: 60, applies_business_hours: false };
  const now = new Date('2026-11-23T11:00:00Z');
  const resumed = { started_at: '2026-11-23T10:00:00Z', paused_at: null, paused_minutes: 40 };
  assert.equal(computeTicketSla(resumed, def, now).elapsed, 20);
  const paused = { started_at: '2026-11-23T10:00:00Z', paused_at: '2026-11-23T10:15:00Z', paused_minutes: 0 };
  assert.equal(computeTicketSla(paused, def, now).remaining, 45);
});
