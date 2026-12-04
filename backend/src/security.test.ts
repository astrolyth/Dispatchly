// Security regression checks — run with `npm test` (no DB needed).
import test from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { buildHtml } from './services/emailNotifier.ts';
import { canViewTicket } from './utils/ticketAccess.ts';

test('JWT_SECRET guard: server refuses to load with missing/weak/placeholder secret', () => {
  const load = (secret: string) =>
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./src/middleware/auth.ts')"], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, JWT_SECRET: secret },
      stdio: 'pipe',
    });
  assert.throws(() => load(''));
  assert.throws(() => load('short'));
  assert.throws(() => load('changeme_use_a_long_random_string_padding'));
  assert.doesNotThrow(() => load('a'.repeat(64)));
});

test('canViewTicket enforces requester / technician visibility', () => {
  const ticket = { created_by_user_id: 1, assigned_to_user_id: 2 };
  assert.equal(canViewTicket({ role: 'client', userId: 1 }, ticket), true);
  assert.equal(canViewTicket({ role: 'client', userId: 9 }, ticket), false);
  assert.equal(canViewTicket({ role: 'hr', userId: 9 }, ticket), false);
  assert.equal(canViewTicket({ role: 'technician', userId: 2 }, ticket), true);
  assert.equal(canViewTicket({ role: 'technician', userId: 9 }, ticket), false);
  assert.equal(canViewTicket({ role: 'agent', userId: 9 }, ticket), true);
});

test('canViewTicket lets watchers in, and only them', () => {
  const ticket = { created_by_user_id: 1, assigned_to_user_id: 2 };
  assert.equal(canViewTicket({ role: 'client', userId: 9 }, ticket, [9]), true);
  assert.equal(canViewTicket({ role: 'client', userId: 8 }, ticket, [9]), false);
  assert.equal(canViewTicket({ role: 'technician', userId: 9 }, ticket, [9]), true);
});

test('notification email HTML escapes the ticket title and message', () => {
  const html = buildHtml({
    message: '<img src=x>',
    ticketId: 1,
    ticketTitle: '<a href="https://evil.example">Reset password</a>',
    type: 'new_ticket',
  });
  assert.ok(!html.includes('<a href="https://evil.example">'));
  assert.ok(!html.includes('<img src=x>'));
  assert.ok(html.includes('&lt;a href=&quot;https://evil.example&quot;&gt;'));
});
