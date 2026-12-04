import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAddress, parseTicketRef, stripQuotedReply, ticketTag } from './services/emailThreading.ts';

test('ticketTag', () => {
  assert.equal(ticketTag(42), '[DSP-#42]');
});

test('parseTicketRef reads the tag and header ids', () => {
  assert.deepEqual(
    parseTicketRef({ subject: 'Re: [DSP-#42] Printer', inReplyTo: '<m1@x>', references: '<m0@x> <m1@x>' }),
    { ticketId: 42, messageIds: ['<m1@x>', '<m0@x>'] }
  );
  assert.equal(parseTicketRef({ subject: 'DSP-42 no brackets' }).ticketId, null);
  assert.deepEqual(parseTicketRef({}), { ticketId: null, messageIds: [] });
});

test('stripQuotedReply keeps only the new text', () => {
  assert.equal(stripQuotedReply('Works now, thanks!\n\nOn Mon, Nov 23, 2026 Alex wrote:\n> old'), 'Works now, thanks!');
  assert.equal(stripQuotedReply('Yes\n-----Original Message-----\nFrom: x'), 'Yes');
  assert.equal(stripQuotedReply('Done.\n\nFrom: Help Desk <help@x>\nSent: Monday'), 'Done.');
  assert.equal(stripQuotedReply('From: me, not a quote\nmore'), 'From: me, not a quote\nmore');
  assert.equal(stripQuotedReply('> only quoted'), '> only quoted');
});

test('normalizeAddress', () => {
  assert.equal(normalizeAddress('Jane Doe <JANE@Ex.com>'), 'jane@ex.com');
  assert.equal(normalizeAddress('  Bob@Ex.com '), 'bob@ex.com');
});
