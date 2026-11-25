# Technician Dispatch & Field Visit — Design

**Date:** 2026-11-25
**Status:** Draft for review
**Scope:** Dispatching an on-site technician from Dispatchly, tracking travel and arrival by GPS, capturing on-site notes, and closing the call with signed documentation and mileage.

---

## 1. Intent

An admin or dispatcher sees every support technician and their live availability, assigns a
ticket that requires a site visit, and the technician — on a phone — accepts it, presses
**Going on site** (location stamped), **I'm on site** (location stamped, distance computed),
adds notes while working, fills in a closing-call document with parts, photos and a customer
signature, and closes the call.

Distance is derived in the backend from the stamped points, never typed in by the technician,
so mileage is auditable.

**Decisions taken by the product owner (2026-11-25):**

| Decision | Choice |
|---|---|
| Distance source | Fully open source — PostGIS + OpenStreetMap data. No Google/commercial routing API. |
| Technician surface, phase 1 | The existing React + Vite + Tailwind web app, mobile-first. |
| Technician surface, phase 2 | A Flutter app against the same API. |
| Closing-call document | Structured text fields, parts with quantities, work photos, customer signature. |
| Visits per ticket | One. A ticket is the work order. |

**Explicitly out of scope:** multi-visit / return-trip jobs, work orders that exist without a
ticket, preventive-maintenance scheduling, route optimisation across a day's jobs, live
breadcrumb tracking of a technician between stops, parts inventory and stock levels,
customer-facing "your technician is 10 minutes away" notifications.

---

## 2. What already exists and is reused unchanged

This feature is deliberately small because most of the dispatch chain is already built. Nothing
below is rewritten.

| Capability | Where it already lives |
|---|---|
| Assignment field + state | `tickets.assigned_to_user_id`, `tickets.assignment_status` (`unassigned → pending_acceptance → accepted / declined`), migrations 007 and 013 |
| Accept / decline, API + UI | `POST /api/tickets/:id/accept`, `/decline` in `ticketController.js`; banner in `TicketDetailPage.jsx` |
| Best-technician suggestion | `services/skillsRouter.js` — scores status tier, verified skill match, open workload, department |
| Technician availability | `users.current_status` (10 states), `agent_status_log`, `work_schedules`, `scheduleManager.js` |
| Technician skills | `skills`, `user_skills` (verified proficiency 1–5), `ticket_required_skills` |
| On-site notes | `ticket_comments` — no new table |
| Labour time | `time_entries` — no new table |
| Notifications, in-app + email | `services/notifier.js` (`notify`, `notifyMany`) |
| Technician sees only their own tickets | `utils/ticketAccess.js#canViewTicket` and the `getTickets` role filter |
| Transactions | `db/tx.js#withTransaction` |
| Resolution + closure fields | `tickets.resolution_notes`, `resolved_at`, `closed_at` |

**The only genuinely new things are:** the location stamps, the distance engine, the closing-call
document with its attachments, the dispatcher board, and the mobile field view.

---

## 3. The dispatch state machine

Ticket status and assignment status are **not** overloaded. `tickets.status` drives SLA,
escalation and every dashboard; `assignment_status` already owns accept/decline. The field
lifecycle gets its own narrow column.

```
assignment_status:   unassigned ──► pending_acceptance ──► accepted
                                            │
                                            └──► declined  (assignment cleared, existing behaviour)

dispatch state:      scheduled ──► en_route ──► on_site ──► work_complete ──► closed
                         ▲             │
                         └─────────────┘  (cancelled by dispatcher, returns to scheduled/unassigned)
```

**Guards.** Each is enforced server-side, inside a transaction, on a row-locked dispatch record:

| Transition | Requires |
|---|---|
| create `scheduled` | `tickets.requires_onsite = TRUE` and a technician assigned |
| → `en_route` | caller is the assigned technician **and** `assignment_status = 'accepted'` |
| → `on_site` | caller is the assigned technician and state is `en_route` |
| → `work_complete` | state is `on_site` and a valid closing-call document is submitted |
| → `closed` | state is `work_complete`; caller may close their own call (`technician` already holds `tickets:close`) |
| → `cancelled` | dispatcher role only, and state is not `closed` |

**Ticket status side-effects**, applied in the same transaction so the two never drift:

- `en_route` → `tickets.status = 'In Progress'` (if still `New`)
- `work_complete` → `status = 'Resolved'`, `resolved_at = NOW()`, `resolution_notes` ← closeout `work_performed`
- `closed` → `status = 'Closed'`, `closed_at = NOW()`

Resolving already calls `onTicketResolved(assigned_to_user_id)` in `scheduleManager` to return
the technician's status from `busy`; the dispatch path reuses that call rather than duplicating it.

**Idempotency.** Field networks drop. Every transition is safe to repeat: the stamp table carries
`UNIQUE (ticket_id, kind)`, the write is `ON CONFLICT DO NOTHING`, and the endpoint returns `200`
with the current dispatch record. A genuinely out-of-order transition (on-site before en-route)
returns `409` with the current state so the client can re-sync. A double-tap never produces a
second stamp and therefore never double-counts mileage.

---

## 4. Data model

Five additions. PostGIS is required (`CREATE EXTENSION postgis`) — see §5 for the operational
consequence.

### 4.1 `tickets.requires_onsite`

```sql
ALTER TABLE tickets ADD COLUMN requires_onsite BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX idx_tickets_onsite ON tickets (requires_onsite) WHERE requires_onsite;
```

Set at creation (service catalogue item or the new-ticket form) or later by an agent. This is the
flag that puts a ticket on the dispatch board; without it nothing about existing tickets changes.

### 4.2 `ticket_dispatch` — one row per ticket

```sql
CREATE TABLE ticket_dispatch (
  id                     SERIAL PRIMARY KEY,
  ticket_id              INT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
  state                  TEXT NOT NULL DEFAULT 'scheduled'
                           CHECK (state IN ('scheduled','en_route','on_site','work_complete','closed','cancelled')),
  technician_user_id     INT REFERENCES users(id) ON DELETE SET NULL,
  scheduled_for          TIMESTAMPTZ,
  dispatched_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_by_user_id  INT REFERENCES users(id) ON DELETE SET NULL,
  en_route_at            TIMESTAMPTZ,
  on_site_at             TIMESTAMPTZ,
  work_complete_at       TIMESTAMPTZ,
  closed_at              TIMESTAMPTZ,

  -- derived travel figures, written once by the server
  travel_km              NUMERIC(8,2),
  travel_minutes         INT,
  prev_ticket_id         INT REFERENCES tickets(id) ON DELETE SET NULL,
  chain_km               NUMERIC(8,2),
  straight_km            NUMERIC(8,2),
  distance_method        TEXT CHECK (distance_method IN ('osrm','pgrouting','haversine')),
  distance_verified      BOOLEAN NOT NULL DEFAULT TRUE,

  -- closing-call document
  work_performed         TEXT,
  root_cause             TEXT,
  recommendations        TEXT,
  follow_up_required     BOOLEAN NOT NULL DEFAULT FALSE,
  follow_up_notes        TEXT,
  customer_name          TEXT,
  customer_signed_at     TIMESTAMPTZ,
  closeout_by_user_id    INT REFERENCES users(id) ON DELETE SET NULL,

  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_dispatch_tech  ON ticket_dispatch (technician_user_id, state);
CREATE INDEX idx_dispatch_state ON ticket_dispatch (state);
```

`technician_user_id` duplicates `tickets.assigned_to_user_id` on purpose: it records *who actually
drove out*, which must survive a later reassignment of the ticket, and it keeps the mileage report
from needing to reconstruct history.

**Why a separate table rather than ~20 columns on `tickets`:** `tickets` is read by every list,
dashboard, SLA and routing query with `SELECT t.*`, and most tickets are never dispatched.
Keeping the field data out of it costs one join on exactly the two screens that need it. It also
leaves the door open to multi-visit jobs later — drop the `UNIQUE` on `ticket_id` and nothing else
changes.

### 4.3 `dispatch_stamps` — append-only location trail

```sql
CREATE TABLE dispatch_stamps (
  id                 BIGSERIAL PRIMARY KEY,
  ticket_id          INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id            INT NOT NULL REFERENCES users(id),
  kind               TEXT NOT NULL CHECK (kind IN ('depart','arrive','close')),
  geog               GEOGRAPHY(POINT, 4326) NOT NULL,
  accuracy_m         REAL,
  source             TEXT NOT NULL DEFAULT 'gps' CHECK (source IN ('gps','manual','unavailable')),
  captured_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  device_captured_at TIMESTAMPTZ,
  UNIQUE (ticket_id, kind)
);
CREATE INDEX idx_stamps_user_time ON dispatch_stamps (user_id, captured_at DESC);
CREATE INDEX idx_stamps_geog      ON dispatch_stamps USING GIST (geog);
```

Rows are inserted and never updated or deleted. Mileage is always re-derivable from them, which
is what makes a disputed expense claim settleable. `device_captured_at` is the phone's own clock,
kept separately from the server's `captured_at` so an offline stamp replayed later is still
honest about when it happened — this is what makes the Flutter offline queue possible without a
schema change.

### 4.4 `dispatch_parts`

```sql
CREATE TABLE dispatch_parts (
  id          SERIAL PRIMARY KEY,
  ticket_id   INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  part_name   TEXT NOT NULL,
  part_number TEXT,
  quantity    NUMERIC(10,2) NOT NULL CHECK (quantity > 0),
  unit        TEXT NOT NULL DEFAULT 'ea',
  notes       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_dispatch_parts_ticket ON dispatch_parts (ticket_id);
```

Free-text `part_name` with an optional `part_number`. No parts catalogue and no stock levels —
if a curated catalogue is wanted later it becomes a `parts` table and a nullable `part_id` here.

### 4.5 `dispatch_attachments`

```sql
CREATE TABLE dispatch_attachments (
  id          SERIAL PRIMARY KEY,
  ticket_id   INT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('photo','signature','document')),
  storage_key TEXT NOT NULL,
  mime        TEXT NOT NULL,
  bytes       INT  NOT NULL,
  caption     TEXT,
  uploaded_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_dispatch_attach_ticket ON dispatch_attachments (ticket_id);
```

`storage_key` is a server-generated relative path, never anything the client sent. One
`signature` row per ticket is enforced in the controller, photos capped at 12 per ticket.

---

## 5. Distance engine — the one place to be careful

### 5.1 The two legs

```
previous job's last stamp ──── chain_km ────► this job's depart stamp
                                                      │
                                                   travel_km
                                                      ▼
                                              this job's arrive stamp
```

- **`travel_km`** — `depart` → `arrive` for this ticket. The distance driven to this job.
- **`chain_km`** — this is the *"distance from previous records"* requirement: the technician's
  most recent stamp on any **other** ticket (their `close`, else `arrive`) → this ticket's
  `depart`. The dead-head leg between jobs.

The previous stamp is resolved as:

```sql
SELECT ticket_id, geog, captured_at
FROM dispatch_stamps
WHERE user_id = $1
  AND ticket_id <> $2
  AND captured_at < $3
ORDER BY captured_at DESC
LIMIT 1;
```

Bounded by a configurable look-back window (default 16 hours) so the first job of a Monday is not
chained to Friday afternoon. Outside the window `chain_km` stays `NULL` — a null means "no claim
made", never zero.

Both figures are **computed once, at the moment of the transition, and stored.** They are not
recalculated on read. OSM data and routing graphs change; a mileage figure already submitted on
an expense claim must not silently move. `straight_km` and `distance_method` are stored alongside
so any later audit can see how a number was produced.

### 5.2 Recommended implementation, and a correction to flag

The requirement is no commercial API, open data only. That is entirely achievable, but *"store
the whole Canada OpenStreetMap in the database and let Postgres calculate it"* conflates two very
different things, and the difference matters:

**Straight-line distance is genuinely a database calculation.** PostGIS `ST_Distance` on
`geography` gives accurate great-circle metres with no OSM data at all:

```sql
SELECT ST_Distance(a.geog, b.geog) / 1000.0 AS km ...
```

Zero infrastructure, sub-millisecond, works in any environment including offline.

**Road distance is not a database calculation.** It needs a routed road graph. Two open-source
routes, both OSM-based and both free of any API key:

| | **OSRM** (recommended) | **pgRouting + osm2pgrouting** |
|---|---|---|
| Where it runs | Its own container on localhost | Inside the same Postgres |
| Data | A Geofabrik `canada-latest.osm.pbf` extract | The same PBF, imported into tables |
| Setup | One `osrm-extract` + `osrm-partition` + `osrm-customize` prep pass, then it serves | A long import; the road graph becomes tens of GB of tables in your production database |
| Query speed | Single-digit milliseconds | Seconds per route on a country-sized graph without contraction work |
| Operational cost | A container to run and a monthly data refresh | Your production DB, its backups and its restore time all grow by the size of Canada's road network |

The prep pass for a country extract is RAM-hungry (tens of GB for Canada) — **verify this against
your target hardware before committing**, as it is a one-time cost but a real one.

**Recommendation:** PostGIS for storage and straight-line distance, plus a self-hosted OSRM
container for road kilometres. That satisfies "fully open source, no API" while keeping routing
out of the database that your tickets live in. If OSRM is ever rejected, the fallback below is
still honest — a straight-line figure correctly labelled `haversine` is far better than a road
figure nobody can reproduce.

### 5.3 The seam

A single module, the only thing that ever needs to change if the provider does:

```js
// services/distance.js
// Returns { km, method } — never throws. Callers always get a usable number.
async function roadDistanceKm(fromPoint, toPoint)
```

Order of attempts:
1. OSRM at `OSRM_URL` (if configured) → `{ km, method: 'osrm' }`
2. PostGIS `ST_Distance` → `{ km, method: 'haversine' }`

A transition **never fails because routing is down.** A technician standing in a server room must
be able to press "I'm on site". When the fallback is used, `distance_method = 'haversine'` records
why, and the mileage report shows those rows as estimates.

### 5.4 GPS reality

| Situation | Behaviour |
|---|---|
| Permission denied | The transition still succeeds. `source = 'unavailable'`, no `geog`-based distance, `distance_verified = FALSE`. Work is never blocked by a permission prompt. |
| Accuracy worse than 200 m | Stamp recorded with its true `accuracy_m`; `distance_verified = FALSE`. |
| Fix times out | Retry once with a 15 s timeout, then treat as unavailable. |
| Dispatcher enters a location manually | `source = 'manual'`, `distance_verified = FALSE`. |

`distance_verified = FALSE` is the single flag a finance or manager view filters on. Unverified
mileage is surfaced, not hidden and not silently trusted.

> **A no-`geog` stamp needs care:** `dispatch_stamps.geog` is `NOT NULL`. When location is
> unavailable, no stamp row is written at all — the timestamp still lands on `ticket_dispatch`
> (`en_route_at` / `on_site_at`) and `distance_verified` goes false. This keeps the stamps table
> meaning exactly "a real position was observed here".

---

## 6. File storage

No blob storage exists in this stack today. The smallest thing that is actually safe:

- **Where:** local disk, `backend/uploads/dispatch/<ticket_id>/<uuid>.<ext>`, path recorded as
  `storage_key`. Swapping to S3 later touches one module because only the key is in the database.
- **How in:** `multer` disk storage — one new dependency, Express 5 has no multipart parser.
  Limits: 10 MB per file, 12 photos per ticket, MIME allowlist `image/jpeg`, `image/png`,
  `image/webp`, `application/pdf`.
- **Filename:** always server-generated UUID. The client's filename is stored only as `caption`
  if at all, never used as a path. The extension is derived from the sniffed MIME type, not from
  the uploaded name.
- **How out:** `GET /api/dispatch/attachments/:id` — an **authenticated** streaming route behind
  `requireAuth` + the existing `requireTicketAccess`. Never `express.static`. These are photographs
  of customer premises; an unguessable URL is not access control.
- **Signature:** the canvas is serialised with `toDataURL('image/png')` and posted inside the
  closeout JSON body. The server validates the `data:image/png;base64,` prefix, enforces a 1 MB
  decoded cap, and writes it through the same attachment path with `kind = 'signature'`. No
  separate multipart request.

`backend/uploads/` is added to `.gitignore`.

---

## 7. API surface

New endpoints only; everything in §2 is called as it stands.

### Dispatcher (admin, manager, agent)

```
GET  /api/dispatch                      ?state=&technician_id=&date=&priority=
     Board data: dispatchable tickets with their dispatch record and technician.

GET  /api/dispatch/technicians
     Roster: id, name, role, current_status, open_ticket_count, active dispatch state,
     last known stamp (position + age), verified skills.

GET  /api/dispatch/suggest/:ticketId
     Thin wrapper over skillsRouter.findBestAgent — returns ranked candidates with scores.

POST /api/tickets/:id/dispatch          { technician_user_id?, scheduled_for? }
     Marks requires_onsite, creates the ticket_dispatch row. If technician_user_id is given it
     delegates assignment to the existing PATCH path so pending_acceptance and notification
     behaviour stay in exactly one place.

POST /api/tickets/:id/dispatch/cancel   { reason }

GET  /api/dispatch/mileage              ?from=&to=&technician_id=
     Per-technician travel_km + chain_km totals, verified and unverified split out.
```

### Technician (the assigned user)

```
GET  /api/dispatch/mine                 ?state=
     Today's jobs for the caller, ordered by priority then scheduled_for.

GET  /api/tickets/:id/dispatch
     Full record: state, timestamps, stamps, distances, parts, attachments, closeout.

POST /api/tickets/:id/dispatch/en-route { lat, lng, accuracy_m, device_captured_at, source }
POST /api/tickets/:id/dispatch/on-site  { lat, lng, accuracy_m, device_captured_at, source }

POST /api/tickets/:id/dispatch/closeout
     { work_performed, root_cause?, recommendations?, follow_up_required,
       follow_up_notes?, customer_name, signature_data_url?,
       parts: [{ part_name, part_number?, quantity, unit?, notes? }] }
     → state work_complete, ticket Resolved.

POST /api/tickets/:id/dispatch/photos   multipart/form-data: file, caption?
POST /api/tickets/:id/dispatch/close    { lat?, lng?, accuracy_m? }  → 'close' stamp, ticket Closed
GET  /api/dispatch/attachments/:id      authenticated stream
```

Notes and labour reuse the existing `POST /api/tickets/:id/comments` and
`POST /api/tickets/:id/time`.

**Validation.** All coordinate payloads: `lat ∈ [-90, 90]`, `lng ∈ [-180, 180]`, both required
together, `accuracy_m >= 0`, `device_captured_at` rejected if more than 24 h from server time.
Closeout requires a non-empty `work_performed`; every part needs a name and `quantity > 0`. Done
with the existing `middleware/validate.js` plus a small coordinate guard.

### Access control

Follows the convention already documented in `middleware/rbac.js`: ticket-adjacent routes use
`requireRole` + `config/constants.js`, not the `role_permissions` table. Two new constants:

```js
const CAN_DISPATCH   = ['admin', 'manager', 'agent'];
const CAN_FIELD_WORK = ['technician', 'agent', 'specialist'];
```

Technician-side routes additionally assert `ticket.assigned_to_user_id === req.user.userId` —
being a technician is not enough, it must be *your* job. `requireTicketAccess` and `canViewTicket`
already prevent a technician from reading anyone else's ticket, so no new visibility code is
needed. No new rows in `permissions`.

---

## 8. Frontend

### 8.1 Dispatch board — `/dispatch` (dispatcher)

Two columns, following the existing `Layout` + `PageHeader` shell and reusing `StatusBadge`,
`PriorityBadge`, `SlaBar`, `EmptyState`.

- **Left — queue.** Tickets with `requires_onsite` and no accepted dispatch. Priority, SLA bar,
  site from `tickets.location`, required skills. Row actions: *Suggest technician* (shows
  `skillsRouter` scores and why), *Assign*.
- **Right — roster.** Every technician with their `current_status` dot, open load, what they are
  currently doing (`en_route to #1042`, `on site 40 min`), last known position age. Assigning is a
  click from a queue row to a roster row.

No map in phase 1. A map needs a tile source, and an open-source tile story (self-hosted or a
public OSM tile policy) is its own decision — deferred deliberately, noted in §12.

### 8.2 Field view — `/field` and `/field/:id` (technician)

Mobile-first, same app, same cookie session. Built with the existing React Router
loader/action pattern used by every current page.

`/field` — a stacked list of my jobs: priority, title, site, SLA remaining, state, and the single
next action.

`/field/:id` — a one-thumb screen:

```
┌─────────────────────────────┐
│ #1042  P2   SLA 2h 14m left │
│ Switch down — Floor 3 IDF   │
│ 📍 1200 Bay St, Toronto     │
│ Requester · phone · tap     │
├─────────────────────────────┤
│  one primary button:        │
│  [ Accept ]                 │  assignment_status = pending_acceptance
│  [ Going on site ]          │  accepted
│  [ I'm on site ]            │  en_route   (shows elapsed + km so far)
│  [ Complete the call ]      │  on_site    (shows time on site)
│  [ Close call ]             │  work_complete
├─────────────────────────────┤
│ Notes          [+ add]      │  → ticket_comments
│ Time           [+ log]      │  → time_entries
│ Photos         [+ camera]   │
├─────────────────────────────┤
│ Travel 18.4 km · 24 min     │
│ From previous job: 6.1 km   │
└─────────────────────────────┘
```

One primary action per state removes any chance of pressing the wrong thing in a parking lot.
Each action is `disabled` while its fetcher is submitting, and the server is idempotent anyway.

The closing-call form is a separate full screen: work performed (required), root cause,
recommendations, follow-up toggle, parts rows with quantities, photo thumbnails, then a signature
canvas with the customer's name, a *Clear* button, and a submit that is disabled until both a
name and a non-empty signature exist.

Photo capture uses `<input type="file" accept="image/*" capture="environment">` — native camera,
no library.

### 8.3 Geolocation client

One small helper, `utils/geo.js`:

```js
// Resolves to { lat, lng, accuracy_m, source, device_captured_at } — never rejects.
// Returns { source: 'unavailable' } on denial or timeout so the caller can still transition.
export async function currentPosition({ timeoutMs = 15000 } = {})
```

`enableHighAccuracy: true`, one retry on timeout. The UI explains before the first prompt why
location is being asked for, and shows the recorded accuracy afterwards so a technician can see
their stamp was poor and say so at the time rather than being surprised by a mileage query weeks
later.

**Deployment requirement:** `navigator.geolocation` requires a secure context. Production must be
HTTPS or location silently never works.

---

## 9. Flutter phase readiness

One backend change is needed before a Flutter client can authenticate, and it is cheap, so it is
listed here rather than discovered later: `middleware/auth.js` currently reads the JWT from an
httpOnly cookie only. Accepting `Authorization: Bearer <token>` as an alternative source is a few
lines and unblocks a native client without weakening the web app, which keeps using the cookie.

The rest of the design is already native-friendly on purpose:

- Every endpoint is JSON over REST; no server-rendered state.
- `device_captured_at` on every stamp plus `UNIQUE (ticket_id, kind)` and `ON CONFLICT DO NOTHING`
  means an offline queue can replay stamps in any order, at any later time, without duplicating
  mileage. The offline queue itself is Flutter-side work, needing no schema change.
- Photos are a plain multipart POST.

---

## 10. Notifications

Through the existing `notifier` (in-app row + email), with new `type` keys:

| Event | Recipients | Type |
|---|---|---|
| Dispatched to a technician | technician | already implemented — the existing `ticket_assigned` notification fires on assignment |
| Technician declined | dispatchers | already implemented |
| En route | requester + dispatchers | `dispatch_en_route` |
| On site | requester + dispatchers | `dispatch_on_site` |
| Closing call submitted | dispatchers | `dispatch_work_complete` |
| Accepted but not en route 30 min past `scheduled_for` | dispatchers | `dispatch_overdue` |

The last one is the only new background job: one more tick inside the existing `slaMonitor`
interval rather than a new scheduler.

---

## 11. Testing

Project convention is `node --test` with `src/*.test.js` (see `time.test.js`, `security.test.js`,
`slaSettings.test.js`). One new file, `src/dispatch.test.js`:

**State machine**
- `on_site` before `en_route` → 409, no stamp written
- `en_route` while `assignment_status = 'pending_acceptance'` → 409
- a technician transitioning someone else's job → 403
- closeout from `scheduled` → 409

**Idempotency**
- two identical `en-route` posts → one stamp, one `en_route_at`, `travel_km` computed once

**Distance**
- haversine against a known pair (Toronto ↔ Ottawa ≈ 352 km great-circle) within 1 %
- `chain_km` picks the correct previous ticket for that technician and ignores other technicians
- a previous stamp older than the look-back window leaves `chain_km` NULL, not 0
- `roadDistanceKm` with OSRM unreachable returns a haversine result and does not throw

**Degraded GPS**
- `source: 'unavailable'` still transitions, writes no stamp, sets `distance_verified = FALSE`
- `lat = 91` → 400

**Closeout**
- `quantity = 0` and empty `work_performed` → 400
- a non-image MIME → 400; `../../etc/passwd` as a filename cannot escape the upload directory
- a successful closeout sets `tickets.status = 'Resolved'` and `resolution_notes`

---

## 12. Deliberate omissions

Each of these was considered and left out; none is blocked by the design.

| Omitted | Why, and the way in later |
|---|---|
| Map on the dispatch board | Needs an open-source tile decision of its own. Positions are stored as PostGIS geographies, so any map library can be dropped in with no schema change. |
| A `sites` table with geocoded addresses | `tickets.location` is free text today. Without site coordinates there is no "did the technician actually arrive at the right address" check. Add a `sites` table plus self-hosted Nominatim geocoding when that check is wanted; `site_geog` then joins the existing stamps. |
| Multi-visit jobs | Per decision. Drop the `UNIQUE` on `ticket_dispatch.ticket_id` and the stamps' `(ticket_id, kind)` becomes `(visit_id, kind)`. |
| Route optimisation across a day | Needs OSRM's trip service and a scheduling model. |
| Live breadcrumb tracking between stops | Two stamps answer the mileage question. Continuous tracking is a different product and a different privacy conversation. |
| Parts catalogue and stock | Free-text parts first; a `parts` table and a nullable `part_id` later. |
| SLA pausing for travel | The SLA engine is not touched. `en_route_at` and `on_site_at` make "time to on-site" reportable, which is the metric usually actually wanted; changing SLA arithmetic is its own decision. |

---

## 13. Phasing

Each phase ends with something usable.

**Phase 1 — Dispatch and travel** *(the core of the request)*
Migration 023: PostGIS extension, `requires_onsite`, `ticket_dispatch`, `dispatch_stamps`.
`services/distance.js` with the haversine path. `dispatchController` + routes for the board,
roster, dispatch, en-route, on-site. `/dispatch` board page. `/field` + `/field/:id` with accept
(existing endpoint), going-on-site, on-site, notes, time. `dispatch.test.js`.
*Usable: a dispatcher assigns, a technician travels, distance is recorded.*

**Phase 2 — Closing the call**
Migration 024: `dispatch_parts`, `dispatch_attachments`, closeout columns. `multer`, upload and
authenticated download routes, signature decoding. Closeout form and close action. Mileage report.
*Usable: the whole workflow end to end.*

**Phase 3 — Road distance**
OSRM container with a Canada extract, `OSRM_URL`, and the OSRM branch of `roadDistanceKm`,
including a documented monthly data-refresh step.
*Upgrade: straight-line figures become road kilometres with no application change.*

**Phase 4 — Flutter enablement**
Bearer-token support in `middleware/auth.js`. Everything else is already in place.

---

## 14. Prerequisites to confirm before Phase 1

1. **PostGIS must be installable** on the target Postgres. Managed providers mostly offer it, a
   bare container does not — `postgis/postgis` or the matching extension package is needed.
   Without it the design falls back to two `DOUBLE PRECISION` columns and a hand-written haversine
   in SQL, which works but loses the GIST index and `ST_Distance`'s accuracy.
2. **HTTPS in production**, or browser geolocation never returns a position.
3. **Writable upload directory**, or a decision to go straight to S3 in Phase 2.
