# Technician Dispatch Phase 2 — Closing the Call Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A technician on site finishes the work, fills in a closing-call document with parts, photos and a customer signature, and closes the call; a dispatcher can then pull a mileage report.

**Architecture:** Phase 1 already shipped the closeout *columns* on `ticket_dispatch` and a state machine that already knows `on_site → work_complete → closed`, so Phase 2 adds two tables, a file-storage seam, two transitions wired through the existing `transition(action)` factory, and the UI. All validation that can be tested without a database goes in a pure module, matching `utils/coords.js`.

**Tech Stack:** Node 26, Express 5, PostgreSQL (no PostGIS), `pg`, `multer` (the one new dependency), `node --test`, React 19 + React Router 7, Tailwind 4, Vite.

**Spec:** `docs/superpowers/specs/2026-11-25-technician-dispatch-design.md` (§4.4, §4.5, §6, §7, §13 Phase 2)
**Phase 1 plan, for context on conventions:** `docs/superpowers/plans/2026-11-25-dispatch-phase-1.md`

## Global Constraints

- **`multer` is the only new dependency permitted.** Nothing else.
- **No PostGIS.** `lat`/`lng` are plain `double precision`. Any `ST_*` call is a defect.
- **The backend test suite must keep running with NO database.** It is currently 38 tests passing. Every new test is a pure unit test or a source-text scrape.
- Migrations are plain `exports.up(client)` / `exports.down(client)` using `client.query`, numbered `024_`, following `migrations/023_dispatch_core.js`.
- Authorisation uses `requireRole` + `src/config/constants.js`, **not** the `role_permissions` table. No rows added to `permissions`.
- **Side effects happen after the transaction commits, never inside it** — this codebase already follows that for notifications, and Phase 2 adds file deletion to the same rule.
- `travel_km`, `chain_km`, `straight_km` are `NUMERIC(8,2)` and the pg driver returns them as **strings** (`"12.25"`). `dispatch_parts.quantity` is `NUMERIC(10,2)` and will behave the same way. Never do arithmetic without `Number()`.
- File limits from spec §6: **10 MB per file, 12 photos per ticket, 1 MB decoded signature**, MIME allowlist `image/jpeg`, `image/png`, `image/webp`, `application/pdf`.
- Commit prefixes `feat:` / `fix:` / `test:`. Biome must be clean on touched files; `npm run check` reports ~26 pre-existing errors in other files, which are known background.
- `backend/.env` has no `JWT_SECRET` unless the user has added one. Run the server for testing as `JWT_SECRET=$(openssl rand -hex 32) node src/index.js`. **Never edit `.env`. Never run `npm run seed`** (it begins `DELETE FROM users`).

## Review Focus

Five input classes the spec implies but which no happy path exercises. Each gets a test in the task that owns it.

1. **A revived dispatch inheriting the previous visit's closeout.** Phase 1's re-dispatch deletes `dispatch_stamps` but Phase 2 adds two more per-visit tables. Without the same treatment, re-dispatching a cancelled job carries over the abandoned visit's parts and — worst of all — **a customer's signature, re-attached to work they never signed for.** (Task 1)
2. **A forged or traversing `storage_key` on download.** `GET /api/dispatch/attachments/:id` resolves a database row to a path on disk; a key containing `../` must never escape the uploads directory. (Task 2)
3. **A signature that is not a PNG, or is a base64 bomb.** The closeout accepts a data URL in a JSON body; a 50 MB string, a `data:text/html` prefix, or malformed base64 must be rejected before anything is written. (Task 3)
4. **Part quantities arriving as strings, zero, or negative.** A form sends `"2"`, not `2`. A `0` or `-1` quantity must be rejected, not stored — `quantity` has a CHECK but a 500 from a constraint violation is the wrong answer. (Task 3)
5. **A requester reading closeout content.** `hr`/`client` roles get a deliberately trimmed dispatch payload. Phase 2 adds work notes, a customer name and site photographs; none may reach them, and they must not be able to download an attachment belonging to their own ticket either. (Task 4)

---

## File Structure

**Backend — created**

| File | Responsibility |
|---|---|
| `backend/migrations/024_dispatch_closeout.js` | `dispatch_parts`, `dispatch_attachments` |
| `backend/src/utils/closeout.js` | Pure validation: closeout payload, parts array, signature data URL |
| `backend/src/services/attachmentStore.js` | The file seam: key generation, path resolution, safe delete |
| `backend/src/controllers/closeoutController.js` | Closeout, photos, download, close, mileage |

**Backend — modified**

| File | Change |
|---|---|
| `backend/src/controllers/dispatchController.js` | Revive and cancel must clear the new per-visit data (Task 1) |
| `backend/src/routes/tickets.js` | Closeout, photos, close routes |
| `backend/src/routes/dispatch.js` | Attachment download, mileage report |
| `backend/src/config/constants.js` | File limits and MIME allowlist |
| `backend/src/dispatch.test.js` | New pure tests |
| `backend/package.json` | `multer` |
| `.gitignore` | `backend/uploads/` |

**Frontend — created**

| File | Responsibility |
|---|---|
| `frontend/src/components/dispatch/SignaturePad.jsx` | Canvas capture → PNG data URL |
| `frontend/src/pages/FieldCloseoutPage.jsx` | `/field/:id/closeout` — the closing-call form |
| `frontend/src/pages/MileageReportPage.jsx` | `/dispatch/mileage` |

**Frontend — modified**

| File | Change |
|---|---|
| `frontend/src/pages/FieldJobPage.jsx` | Primary action extends to `work_complete` and `closed` |
| `frontend/src/pages/TicketDetailPage.jsx` | Dispatch panel shows the closeout, parts and photos |
| `frontend/src/App.jsx`, `components/layout/Sidebar.jsx` | Two routes, one nav entry |

---

## Task 1: Schema, and extending the clean-slate rule

**Files:**
- Create: `backend/migrations/024_dispatch_closeout.js`
- Modify: `backend/src/controllers/dispatchController.js`, `backend/src/dispatch.test.js`, `backend/src/config/constants.js`

**Interfaces:**
- Consumes: the existing `createDispatch` revive path and `cancelDispatch`.
- Produces: tables `dispatch_parts`, `dispatch_attachments`. From `constants.js`: `UPLOAD_MAX_BYTES` (10485760), `UPLOAD_MAX_PHOTOS` (12), `SIGNATURE_MAX_BYTES` (1048576), `UPLOAD_MIME_ALLOWLIST` (`['image/jpeg','image/png','image/webp','application/pdf']`).

- [ ] **Step 1: Write the migration**

Copy the DDL for both tables verbatim from spec §4.4 and §4.5, including both indexes. `exports.down` drops `dispatch_attachments` then `dispatch_parts`.

- [ ] **Step 2: Apply and round-trip**

Run: `cd backend && npm run migrate up && npm run migrate:status`
Expected: `024_dispatch_closeout.js` applied, 0 pending.
Run: `npm run migrate:down && npm run migrate up`
Expected: both succeed.

- [ ] **Step 3: Write the failing test for the clean-slate rule**

Phase 1 has a test named `every per-visit ticket_dispatch column is reset by the re-dispatch ON CONFLICT`. Add a sibling beside it, in the same source-scrape style (it uses a `readSrc` helper already in the file):

```js
test('re-dispatch clears every per-visit table, not just the stamps', () => {
  const controller = readSrc('src/controllers/dispatchController.js');
  // A revived visit must not inherit the abandoned visit's parts or — worst case —
  // the customer's signature, re-attached to work they never signed for.
  for (const table of ['dispatch_stamps', 'dispatch_parts', 'dispatch_attachments']) {
    assert.ok(
      new RegExp(`DELETE FROM ${table}\\s+WHERE ticket_id`).test(controller),
      `createDispatch's revive path never clears ${table}`
    );
  }
});

test('cancelling a dispatch clears the closeout, not just the distances', () => {
  const controller = readSrc('src/controllers/dispatchController.js');
  const cancel = controller.match(/const cancelDispatch[\s\S]*?\n};/);
  assert.ok(cancel, 'could not find cancelDispatch');
  for (const col of ['work_performed', 'root_cause', 'recommendations', 'follow_up_notes',
                     'customer_name', 'customer_signed_at', 'closeout_by_user_id']) {
    assert.ok(new RegExp(`\\b${col}\\s*=`).test(cancel[0]), `cancelDispatch leaves ${col} set`);
  }
});
```

- [ ] **Step 4: Run the tests to verify they fail**

Run: `cd backend && npm test`
Expected: both new tests FAIL — the revive path currently deletes only `dispatch_stamps`, and `cancelDispatch` nulls only the distance columns.

- [ ] **Step 5: Extend the revive path and cancel**

In `createDispatch`'s transaction, alongside the existing `DELETE FROM dispatch_stamps`, delete the ticket's `dispatch_parts` and `dispatch_attachments` rows. **Before deleting the attachment rows, SELECT their `storage_key` values into a variable**; return them from the transaction and unlink the files **after the commit**, best-effort, each in its own try/catch. Deleting files inside the transaction would destroy them even on a rollback — this follows the same after-commit rule the notifications already use.

In `cancelDispatch`, extend the existing distance-nulling `UPDATE` to also null every closeout column, and delete that ticket's parts and attachments the same way (`cancel` is reachable from `work_complete`, so a cancelled row can hold a full signed closeout).

Extend the comment above the stamp deletion to say the exception now covers all three per-visit tables.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd backend && npm test`
Expected: PASS, and the existing 38 still pass.

- [ ] **Step 7: Add the constants and commit**

Add the four upload constants from the Interfaces block to `backend/src/config/constants.js` and its `module.exports`. Add `backend/uploads/` to `.gitignore`.

```bash
cd backend && npm run check
git add migrations/024_dispatch_closeout.js src/controllers/dispatchController.js src/config/constants.js src/dispatch.test.js ../.gitignore
git commit -m "feat: add closeout tables and extend the clean-slate rule to them"
```

---

## Task 2: The attachment store

**Files:**
- Create: `backend/src/services/attachmentStore.js`
- Modify: `backend/src/dispatch.test.js`, `backend/package.json`

**Interfaces:**
- Consumes: `UPLOAD_MIME_ALLOWLIST` from constants.
- Produces:
  - `extensionFor(mime)` → `'jpg' | 'png' | 'webp' | 'pdf'`, or `null` for anything not on the allowlist.
  - `buildStorageKey(ticketId, mime)` → `'dispatch/<ticketId>/<uuid>.<ext>'`. Pure apart from the UUID.
  - `resolvePath(storageKey)` → absolute path under the uploads root, **or throws** if the key escapes it.
  - `writeBuffer(storageKey, buffer)` → `Promise<void>`, creating directories as needed.
  - `removeKey(storageKey)` → `Promise<void>`, never throws for a missing file.
- The uploads root is `backend/uploads`. `crypto.randomUUID()` is in the Node standard library — **do not add a uuid dependency.**

- [ ] **Step 1: Write the failing tests**

```js
test('extensionFor maps the allowlist and rejects everything else', () => {
  const { extensionFor } = require('./services/attachmentStore');
  assert.equal(extensionFor('image/jpeg'), 'jpg');
  assert.equal(extensionFor('image/png'), 'png');
  assert.equal(extensionFor('image/webp'), 'webp');
  assert.equal(extensionFor('application/pdf'), 'pdf');
  for (const bad of ['text/html', 'image/svg+xml', 'application/octet-stream', '', null, undefined]) {
    assert.equal(extensionFor(bad), null, `${bad} must not be accepted`);
  }
});

test('buildStorageKey never uses client input in the filename', () => {
  const { buildStorageKey } = require('./services/attachmentStore');
  const key = buildStorageKey(42, 'image/png');
  assert.match(key, /^dispatch\/42\/[0-9a-f-]{36}\.png$/);
  // Two calls never collide.
  assert.notEqual(key, buildStorageKey(42, 'image/png'));
});

test('resolvePath refuses to escape the uploads root', () => {
  const { resolvePath } = require('./services/attachmentStore');
  for (const evil of [
    '../../etc/passwd',
    'dispatch/../../etc/passwd',
    '/etc/passwd',
    'dispatch/1/../../../../etc/passwd',
  ]) {
    assert.throws(() => resolvePath(evil), /outside|invalid/i, `${evil} must be refused`);
  }
  // A legitimate key resolves inside the root.
  const ok = resolvePath('dispatch/7/abc.png');
  assert.ok(ok.includes('uploads'), ok);
  assert.ok(ok.endsWith('dispatch/7/abc.png'), ok);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module './services/attachmentStore'`.

- [ ] **Step 3: Implement `attachmentStore.js`**

Resolve with `path.resolve(UPLOADS_ROOT, key)` and then assert the result starts with `UPLOADS_ROOT + path.sep` — comparing resolved absolute paths is the check that actually holds, not string-scanning the key for `..`. Throw an `Error` with a numeric `.status` of 400 so the controller can surface it, matching how `dispatchState` signals.

- [ ] **Step 4: Run to verify they pass**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Install multer and commit**

```bash
cd backend && npm install multer
npm run check && npm test
git add src/services/attachmentStore.js src/dispatch.test.js package.json package-lock.json
git commit -m "feat: add attachment store with path-traversal guard"
```

---

## Task 3: Closeout validation and the work_complete transition

**Files:**
- Create: `backend/src/utils/closeout.js`, `backend/src/controllers/closeoutController.js`
- Modify: `backend/src/routes/tickets.js`, `backend/src/dispatch.test.js`

**Interfaces:**
- Consumes: `assertTransition`/`ticketStatusFor` from `services/dispatchState`; `withTransaction`; `notify`/`notifyMany`; `onTicketResolved` from `services/scheduleManager`; `attachmentStore` (Task 2); the limits from constants.
- Produces:
  - From `utils/closeout.js`: `validateCloseout(body)` → `{ ok: true, value: { work_performed, root_cause, recommendations, follow_up_required, follow_up_notes, customer_name, parts: [...] } }` or `{ ok: false, error }`; and `decodeSignature(dataUrl)` → `{ ok: true, buffer, mime: 'image/png' }` or `{ ok: false, error }`.
  - From `closeoutController.js`: `submitCloseout`.

- [ ] **Step 1: Write the failing tests**

```js
test('validateCloseout requires work performed and a customer name', () => {
  const { validateCloseout } = require('./utils/closeout');
  assert.equal(validateCloseout({ customer_name: 'A' }).ok, false);
  assert.equal(validateCloseout({ work_performed: '   ', customer_name: 'A' }).ok, false);
  assert.equal(validateCloseout({ work_performed: 'Replaced PSU' }).ok, false);
  assert.equal(validateCloseout({ work_performed: 'Replaced PSU', customer_name: 'A' }).ok, true);
});

test('validateCloseout coerces and bounds part quantities', () => {
  const { validateCloseout } = require('./utils/closeout');
  const base = { work_performed: 'x', customer_name: 'A' };
  const ok = validateCloseout({ ...base, parts: [{ part_name: 'PSU', quantity: '2' }] });
  assert.equal(ok.ok, true);
  assert.strictEqual(ok.value.parts[0].quantity, 2);
  assert.equal(ok.value.parts[0].unit, 'ea');
  for (const q of [0, -1, 'abc', null, undefined, '']) {
    assert.equal(validateCloseout({ ...base, parts: [{ part_name: 'PSU', quantity: q }] }).ok,
      false, `quantity ${JSON.stringify(q)} must be rejected`);
  }
  assert.equal(validateCloseout({ ...base, parts: [{ quantity: 1 }] }).ok, false); // no name
  assert.equal(validateCloseout({ ...base, parts: 'not-an-array' }).ok, false);
  assert.equal(validateCloseout({ ...base, parts: [] }).ok, true); // parts are optional
});

test('decodeSignature accepts only a PNG data URL within the size cap', () => {
  const { decodeSignature } = require('./utils/closeout');
  const png = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;
  const good = decodeSignature(png);
  assert.equal(good.ok, true);
  assert.equal(good.mime, 'image/png');
  assert.ok(Buffer.isBuffer(good.buffer));
  for (const bad of [
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'not-a-data-url',
    'data:image/png;base64,!!!not-base64!!!',
    '',
    null,
  ]) {
    assert.equal(decodeSignature(bad).ok, false, `${bad} must be rejected`);
  }
  // Over the 1 MB decoded cap.
  const huge = `data:image/png;base64,${Buffer.alloc(1048577).toString('base64')}`;
  assert.equal(decodeSignature(huge).ok, false);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module './utils/closeout'`.

- [ ] **Step 3: Implement `utils/closeout.js`**

Trim strings before testing emptiness, so `"   "` is not a valid `work_performed`. Coerce quantity with the same presence-before-`Number()` discipline `utils/coords.js` uses — `Number(null)` is `0` and `Number('')` is `0`, and both must be rejected rather than becoming a quantity. For `decodeSignature`, match the prefix strictly, decode with `Buffer.from(b64, 'base64')`, and reject if re-encoding the buffer does not reproduce the input (that is how you catch malformed base64, which `Buffer.from` otherwise silently truncates). Check the decoded length against `SIGNATURE_MAX_BYTES`.

- [ ] **Step 4: Run to verify they pass**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Implement `submitCloseout`**

`POST /api/tickets/:id/dispatch/closeout`. Mirror the structure of `transition` in `dispatchController.js` — read it first. In one `withTransaction`:
1. Lock the `ticket_dispatch` row `FOR UPDATE`, and the `tickets` row too (Phase 1 learned this the hard way).
2. 404 when there is no dispatch.
3. `validateCloseout(req.body)` → 400 with its `error`.
4. The caller must be the assigned technician — 403 otherwise, checked **before** any state comparison, which is the ordering Phase 1 settled on.
5. Idempotency: if the state is already `work_complete`, return 200 with the existing record and write nothing.
6. `assertTransition(state, 'work_complete', ...)` → surface `err.status`.
7. `DELETE FROM dispatch_parts WHERE ticket_id = $1` then insert the submitted parts — so re-submitting a correction does not duplicate them.
8. When a signature is supplied: `decodeSignature`, write it through the attachment store, and upsert exactly one `kind='signature'` row for the ticket, removing any previous signature's row and file key.
9. `UPDATE ticket_dispatch` with the closeout columns, `state='work_complete'`, `work_complete_at=NOW()`, `closeout_by_user_id`, and `customer_signed_at` when a signature was supplied.
10. `ticketStatusFor('work_complete')` is `'Resolved'` — set `tickets.status`, `resolved_at = NOW()`, and `resolution_notes` from `work_performed`.

After commit: `onTicketResolved(technician_user_id)` (fire-and-forget, as `ticketController` does), and notify the dispatchers and requester with type `dispatch_work_complete`. Unlink any replaced signature file after commit.

- [ ] **Step 6: Wire the route**

In `backend/src/routes/tickets.js`:
```js
router.post('/:id/dispatch/closeout', requireRole(...CAN_FIELD_WORK), requireTicketAccess, submitCloseout);
```

- [ ] **Step 7: Verify against the running server**

Start the backend with a throwaway secret. Dispatch a fresh ticket to technician 4, accept, en-route, on-site, then:
```bash
curl -s -b /tmp/tech.jar -X POST localhost:3001/api/tickets/<id>/dispatch/closeout \
  -H 'Content-Type: application/json' \
  -d '{"work_performed":"Replaced the PSU","customer_name":"Dana Ops","parts":[{"part_name":"PSU 650W","quantity":"1"}]}'
```
Expected: 200, state `work_complete`; the ticket becomes `Resolved` with `resolution_notes` set; one row in `dispatch_parts` with `quantity` `1.00`. Re-post the same body and confirm it does not duplicate the part. Post as a different technician and confirm 403. Post with `"quantity":0` and confirm 400, not a 500 from the CHECK constraint.

- [ ] **Step 8: Commit**

```bash
cd backend && npm run check && npm test
git add src/utils/closeout.js src/controllers/closeoutController.js src/routes/tickets.js src/dispatch.test.js
git commit -m "feat: add closing-call submission with parts and signature"
```

---

## Task 4: Photos, authenticated download, and closing the call

**Files:**
- Modify: `backend/src/controllers/closeoutController.js`, `backend/src/routes/tickets.js`, `backend/src/routes/dispatch.js`, `backend/src/dispatch.test.js`

**Interfaces:**
- Consumes: `attachmentStore`, the upload limits, `REQUESTER_ROLES` from constants.
- Produces: `uploadPhoto`, `downloadAttachment`, `closeCall` exported from `closeoutController.js`.

- [ ] **Step 1: Implement `uploadPhoto`**

`POST /api/tickets/:id/dispatch/photos`, `multipart/form-data` with fields `file` and optional `caption`. Configure multer with **memory storage** (not disk) so the bytes go through `attachmentStore.writeBuffer` and the file is never written under a client-controlled name even transiently; set `limits.fileSize` to `UPLOAD_MAX_BYTES`.

Reject with 400 when `extensionFor(file.mimetype)` is `null`. **Do not trust the multipart `mimetype` alone** — also check the buffer's magic bytes for the image types (`FF D8 FF` for JPEG, `89 50 4E 47` for PNG, `RIFF....WEBP` for WebP, `%PDF` for PDF) and reject on a mismatch. Count existing `kind='photo'` rows for the ticket and reject with 400 past `UPLOAD_MAX_PHOTOS`. The caller must be the assigned technician.

- [ ] **Step 2: Implement `downloadAttachment`**

`GET /api/dispatch/attachments/:id`. Load the row, then apply the ticket's own access rule — reuse `canViewTicket` from `utils/ticketAccess.js` rather than reimplementing it — and **additionally refuse `REQUESTER_ROLES`**, because an `hr` or `client` user passes `canViewTicket` on their own ticket but must not receive site photographs or a signature image (spec §6 and the trimmed payload in `getDispatch`). Resolve the path through `attachmentStore.resolvePath`, set `Content-Type` from the stored `mime` and `Content-Length` from the stored `bytes`, and stream the file. Never use `express.static`.

- [ ] **Step 3: Implement `closeCall`**

`POST /api/tickets/:id/dispatch/close`, optional `{ lat, lng, accuracy_m }`. Reuse `validateStamp` from `utils/coords.js`. Same transaction shape as the closeout: lock, 403 on the wrong actor, idempotent on `closed`, `assertTransition(state, 'close', ...)`. Write a `kind='close'` stamp when a position is supplied, with `ON CONFLICT (ticket_id, kind) DO NOTHING`. Set `state='closed'`, `closed_at=NOW()`, and the ticket to `Closed` with `closed_at`.

- [ ] **Step 4: Write the tests for the magic-byte check**

The byte-sniffing is pure and belongs in `utils/closeout.js` as `sniffMime(buffer)` → a mime string or `null`, so it can be tested without a server:

```js
test('sniffMime identifies the allowlisted types and rejects a disguised file', () => {
  const { sniffMime } = require('./utils/closeout');
  assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(sniffMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(sniffMime(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  // An HTML file renamed to .png with a forged multipart mimetype.
  assert.equal(sniffMime(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(sniffMime(Buffer.alloc(0)), null);
});
```
Write the test, run it to see it fail, implement `sniffMime`, run it again.

- [ ] **Step 5: Wire the routes**

```js
// routes/tickets.js
router.post('/:id/dispatch/photos', requireRole(...CAN_FIELD_WORK), requireTicketAccess, upload.single('file'), uploadPhoto);
router.post('/:id/dispatch/close',  requireRole(...CAN_FIELD_WORK), requireTicketAccess, closeCall);
// routes/dispatch.js — note: must not be shadowed by an existing parameterised route
router.get('/attachments/:id', downloadAttachment);
```

- [ ] **Step 6: Verify against the running server**

Upload a real small PNG and confirm 200 and a row in `dispatch_attachments` whose `storage_key` matches `dispatch/<ticket>/<uuid>.png`. Then:
- upload a text file renamed `.png` with a forged `Content-Type: image/png` → **400**
- `GET /api/dispatch/attachments/<id>` as the technician → 200 with the right `Content-Type`
- the same URL as `client@dispatchly.com` on **their own** ticket → **403**
- `POST .../close` as the technician → 200, ticket becomes `Closed`
Paste every response.

- [ ] **Step 7: Commit**

```bash
cd backend && npm run check && npm test
git add src/controllers/closeoutController.js src/routes/tickets.js src/routes/dispatch.js src/utils/closeout.js src/dispatch.test.js
git commit -m "feat: add site photos, authenticated download and call closing"
```

---

## Task 5: Mileage report

**Files:**
- Modify: `backend/src/controllers/closeoutController.js`, `backend/src/routes/dispatch.js`

**Interfaces:**
- Produces: `getMileageReport` — `GET /api/dispatch/mileage?from=&to=&technician_id=`, behind `requireRole(...CAN_DISPATCH)`.

- [ ] **Step 1: Implement the report**

Group completed visits by technician over the date range (filter on `ticket_dispatch.on_site_at`). Per technician return: name, visit count, `travel_km` total, `chain_km` total, and **the verified and unverified totals split out** (`distance_verified`), because spec §5.4 makes that distinction the whole point of the flag. Sum in SQL with `SUM(...)::numeric`, and remember the result arrives as a **string** — do not add it to anything in JavaScript without `Number()`.

Exclude `cancelled` dispatches. Validate that `from`/`to` parse as dates and return 400 otherwise; default to the last 30 days when absent.

- [ ] **Step 2: Verify**

Curl the endpoint as admin with and without a date range, and as a technician (expect 403). Confirm a cancelled dispatch's distances are absent from the totals. Paste the responses.

- [ ] **Step 3: Commit**

```bash
cd backend && npm run check && npm test
git commit -am "feat: add per-technician mileage report"
```

---

## Task 6: The closing-call form

**Files:**
- Create: `frontend/src/components/dispatch/SignaturePad.jsx`, `frontend/src/pages/FieldCloseoutPage.jsx`
- Modify: `frontend/src/pages/FieldJobPage.jsx`, `frontend/src/App.jsx`

**Interfaces:**
- Consumes: `POST /api/tickets/:id/dispatch/closeout`, `/photos`, `/close`.
- Produces: `FieldCloseoutPage` with `fieldCloseoutLoader` and `fieldCloseoutAction`; `SignaturePad({ onChange })` emitting a PNG data URL or `null` when cleared.

- [ ] **Step 1: Build `SignaturePad`**

A `<canvas>` with pointer events (`onPointerDown/Move/Up` covers mouse, touch and stylus in one set of handlers — do not write separate touch handlers). A **Clear** button. Call `onChange(canvas.toDataURL('image/png'))` on stroke end and `onChange(null)` on clear. Set the canvas backing store to its displayed size times `devicePixelRatio` or the signature will be blurry on a phone. Give it `touch-action: none` so the page does not scroll while signing.

- [ ] **Step 2: Build the closeout form at `/field/:id/closeout`**

Mobile-first, following the conventions in `FieldJobPage.jsx`. Fields: work performed (required, textarea), root cause, recommendations, a follow-up toggle with notes, a parts list with add/remove rows (name, optional part number, quantity, unit), a photo input (`<input type="file" accept="image/*" capture="environment">`, uploading each immediately to `/photos` and showing thumbnails), then the customer's name and the signature pad. Submit is disabled until work performed and a customer name are non-empty and a signature exists.

On success, navigate back to `/field/:id`.

- [ ] **Step 3: Extend the primary action**

In `FieldJobPage.jsx`, extend the action `switch`: `on_site` → **Complete the call**, linking to `/field/:id/closeout`; `work_complete` → **Close call**, posting to `/close` with `currentPosition()` from `utils/geo.js`; `closed` → no action, show a completed summary. Keep the existing disabled-while-submitting behaviour.

- [ ] **Step 4: Verify**

`cd frontend && npm run build` must pass. Report the tail.

- [ ] **Step 5: Commit**

```bash
cd frontend && npm run check
git add src/components/dispatch/SignaturePad.jsx src/pages/FieldCloseoutPage.jsx src/pages/FieldJobPage.jsx src/App.jsx
git commit -m "feat: add the closing-call form with signature capture"
```

---

## Task 7: Mileage page and the closeout on the ticket

**Files:**
- Create: `frontend/src/pages/MileageReportPage.jsx`
- Modify: `frontend/src/pages/TicketDetailPage.jsx`, `frontend/src/App.jsx`, `frontend/src/components/layout/Sidebar.jsx`

- [ ] **Step 1: Build `/dispatch/mileage`**

A date-range form and a per-technician table: visits, travel km, inter-job km, total, and an "unverified" column. Wrap it in `RoleGate` with `CAN_DISPATCH`, as `/dispatch` does. **`Number()` every total before formatting** — they arrive as strings.

- [ ] **Step 2: Extend the ticket page's dispatch panel**

Show the closeout when present: work performed, root cause, recommendations, follow-up, the parts table, photo thumbnails linking to the authenticated download route, and the customer name with the signature image. All of it staff-only — the backend already trims the payload for `hr`/`client`, and the panel must not assume those keys exist.

- [ ] **Step 3: Register the route and nav**

Add `/dispatch/mileage` to `App.jsx` and a nav entry beside `Dispatch` in `Sidebar.jsx`, visible to `CAN_DISPATCH`.

- [ ] **Step 4: Verify and commit**

`npm run build` passes; `npm run check` clean.
```bash
git add -A && git commit -m "feat: surface the closeout and a mileage report"
```

---

## Done when

- `cd backend && npm test` passes, above the current 38.
- A technician on site can submit a closing call with parts, photos and a signature, then close it; the ticket becomes `Resolved` then `Closed`.
- Re-dispatching a cancelled visit leaves **no** trace of the previous visit's parts, photos or signature.
- A `client` cannot download a photo attached to their own ticket.
- A file whose bytes are not the type it claims is rejected.
- A dispatcher can pull a mileage report with verified and unverified totals separated.
