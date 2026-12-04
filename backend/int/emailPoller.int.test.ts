// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { ImapFlow } from 'imapflow';
import pool from '../src/db/pool.ts';
import { pollOnce } from '../src/services/emailPoller.ts';
import { resetDb } from '../testkit/index.ts';

before(resetDb);
after(() => pool.end());

// Like imapflow, one command at a time: a command sent while FETCH is still streaming fails
// here (a real server connection would hang instead).
function fakeMailbox(raw: string[]) {
  let fetching = false;
  const flagged: number[] = [];
  const client = {
    connect: async () => {},
    mailboxOpen: async () => {},
    logout: async () => {},
    search: async () => raw.map((_, i) => i + 1),
    async *fetch(seqs: number[]) {
      fetching = true;
      try {
        for (const seq of seqs) yield { seq, source: Buffer.from(raw[seq - 1]) };
      } finally {
        fetching = false;
      }
    },
    messageFlagsAdd: async (seqs: number[]) => {
      if (fetching) throw new Error('command sent during FETCH');
      flagged.push(...seqs);
    },
  };
  return { client: client as unknown as ImapFlow, flagged };
}

const mail = (id: string) =>
  `From: Jo <jo@example.test>\r\nSubject: Printer\r\nMessage-ID: <${id}@example.test>\r\n\r\nJammed\r\n`;

test('poller makes one ticket per message and marks new and duplicate mail as read', async () => {
  const { client, flagged } = fakeMailbox([mail('a'), mail('a'), mail('b')]);
  await pollOnce(client);
  assert.deepEqual(flagged, [1, 2, 3]);
  const { rows } = await pool.query(`SELECT 1 FROM tickets WHERE source = 'email'`);
  assert.equal(rows.length, 2);
});
