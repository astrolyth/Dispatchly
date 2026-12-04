// Side-effect import first: sets the test DB env before src/db/pool.ts loads.
import '../testkit/env.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pool from '../src/db/pool.ts';
import { resolvePath } from '../src/services/attachmentStore.ts';
import { api, createUser, insertTicket, loginAs, resetDb, startTestApp } from '../testkit/index.ts';

type Attachment = { id: number; original_name: string; is_internal: boolean; storage_key?: string };

let app: Awaited<ReturnType<typeof startTestApp>>;
let agent: Awaited<ReturnType<typeof createUser>>;
let agentCookie: string;
let clientCookie: string;
let otherCookie: string;
let ticketId: number;
const keys: string[] = []; // files this test wrote, removed at the end

before(async () => {
  await resetDb();
  app = await startTestApp();
  agent = await createUser({ role: 'agent' });
  const client = await createUser({ role: 'client' });
  agentCookie = await loginAs(app.baseUrl, agent);
  clientCookie = await loginAs(app.baseUrl, client);
  otherCookie = await loginAs(app.baseUrl, await createUser({ role: 'client' }));
  ticketId = (await insertTicket({ created_by_user_id: client.id })).id;
});
after(async () => {
  const { rows } = await pool.query<{ storage_key: string }>('SELECT storage_key FROM ticket_attachments');
  for (const k of [...keys, ...rows.map((r) => r.storage_key)]) fs.rmSync(resolvePath(k), { force: true });
  await app.close();
  await pool.end();
});

async function upload(cookie: string, files: [BlobPart, string, string][], extra: Record<string, string> = {}) {
  const form = new FormData();
  for (const [body, name, type] of files) form.append('files', new Blob([body], { type }), name);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  const res = await fetch(`${app.baseUrl}/api/tickets/${ticketId}/attachments`, {
    method: 'POST',
    headers: { cookie },
    body: form,
  });
  return { status: res.status, json: (await res.json()) as { attachments: Attachment[]; error?: string } };
}

const download = (cookie: string, id: number) =>
  fetch(`${app.baseUrl}/api/attachments/${id}/download`, { headers: { cookie } });

test('upload, list, download round-trip with safe headers', async () => {
  const up = await upload(clientCookie, [['<script>x</script>', 'evil.html', 'text/html']]);
  assert.equal(up.status, 201);
  const [a] = up.json.attachments;
  assert.equal(a.original_name, 'evil.html');
  assert.equal(a.storage_key, undefined); // never sent to clients

  const dl = await download(clientCookie, a.id);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;.*filename\*=UTF-8''evil\.html/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dl.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(await dl.text(), '<script>x</script>');

  const png = await upload(agentCookie, [[new Uint8Array([137, 80, 78, 71]), 'shot.png', 'image/png']]);
  const img = await download(agentCookie, png.json.attachments[0].id);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.match(img.headers.get('content-disposition') ?? '', /^inline;/);
});

test('internal attachment is invisible to requester, and other users get 403', async () => {
  const up = await upload(agentCookie, [['secret', 'notes.txt', 'text/plain']], { is_internal: 'true' });
  assert.equal(up.status, 201);
  const id = up.json.attachments[0].id;
  assert.equal(up.json.attachments[0].is_internal, true);

  const list = await api<{ attachments: Attachment[] }>(app.baseUrl, clientCookie, 'GET', `/api/tickets/${ticketId}/attachments`);
  assert.ok(!list.json.attachments.some((x) => x.id === id));
  assert.equal((await download(clientCookie, id)).status, 404);

  // A requester cannot mark their own upload internal
  const own = await upload(clientCookie, [['x', 'a.txt', 'text/plain']], { is_internal: 'true' });
  assert.equal(own.json.attachments[0].is_internal, false);

  assert.equal((await download(otherCookie, own.json.attachments[0].id)).status, 403);
  const listOther = await api(app.baseUrl, otherCookie, 'GET', `/api/tickets/${ticketId}/attachments`);
  assert.equal(listOther.status, 403);
});

test('0-byte → 400, 11 MB → 413, path-traversal name stored under a random key', async () => {
  assert.equal((await upload(agentCookie, [['', 'empty.txt', 'text/plain']])).status, 400);
  assert.equal((await upload(agentCookie, [[new Uint8Array(11 * 1024 * 1024), 'big.bin', 'application/octet-stream']])).status, 413);

  const up = await upload(agentCookie, [['data', '../../etc/passwd', 'text/plain']]);
  assert.equal(up.status, 201);
  assert.equal(up.json.attachments[0].original_name, 'passwd');
  const { rows: [row] } = await pool.query('SELECT storage_key FROM ticket_attachments WHERE id = $1', [up.json.attachments[0].id]);
  assert.match(row.storage_key, new RegExp(`^tickets/${ticketId}/[0-9a-f-]{36}$`));
  assert.ok(fs.existsSync(resolvePath(row.storage_key)));
});

test('delete: uploader or manager only; row and file go', async () => {
  const up = await upload(agentCookie, [['bye', 'bye.txt', 'text/plain']]);
  const id = up.json.attachments[0].id;
  const { rows: [row] } = await pool.query('SELECT storage_key FROM ticket_attachments WHERE id = $1', [id]);
  assert.equal((await api(app.baseUrl, clientCookie, 'DELETE', `/api/attachments/${id}`)).status, 403);
  assert.equal((await api(app.baseUrl, agentCookie, 'DELETE', `/api/attachments/${id}`)).status, 200);
  assert.equal((await pool.query('SELECT 1 FROM ticket_attachments WHERE id = $1', [id])).rowCount, 0);
  assert.ok(!fs.existsSync(resolvePath(row.storage_key)));
  const { rows } = await pool.query(`SELECT action FROM audit_events WHERE entity_id = $1 AND action LIKE 'attachment_%' ORDER BY id`, [ticketId]);
  assert.ok(rows.some((r) => r.action === 'attachment_deleted'));
});
