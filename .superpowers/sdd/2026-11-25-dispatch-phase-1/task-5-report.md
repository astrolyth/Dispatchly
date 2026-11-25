# Task 5 report: dispatcher endpoints

Files: backend/src/controllers/dispatchController.js (new), backend/src/routes/dispatch.js (new), backend/src/routes/tickets.js, backend/src/index.js.

## Handlers and SQL
- getBoard: `SELECT t.*, d.state AS dispatch_state, d.technician_user_id, tu.name AS technician_name, d.scheduled_for, d.dispatched_at, d.en_route_at, d.on_site_at, d.work_complete_at FROM tickets t LEFT JOIN ticket_dispatch d ON d.ticket_id=t.id LEFT JOIN users tu ON tu.id=d.technician_user_id WHERE t.requires_onsite AND t.status NOT IN ('Closed') [+ d.state / d.technician_user_id / t.priority filters] ORDER BY t.priority ASC, t.created_at ASC`; rows mapped through `enrich`.
- getTechnicians: users (is_active, role = ANY(CAN_FIELD_WORK)) with the skillsRouter open-ticket correlated subquery, a LATERAL for the current non-terminal ticket_dispatch row, and a LATERAL for the latest dispatch_stamps row (plain `lat`, `lng`, `captured_at AS last_seen_at`; no PostGIS).
- suggestTechnician: loads ticket (404 if missing), `findBestAgent`, returns `{suggested}`.
- createDispatch (single withTransaction): `SELECT ... FROM ticket_dispatch WHERE ticket_id=$1 FOR UPDATE`; `UPDATE tickets SET requires_onsite=TRUE`; `INSERT INTO ticket_dispatch ... ON CONFLICT (ticket_id) DO UPDATE SET scheduled_for, technician_user_id, dispatched_by_user_id, state='scheduled', updated_at`; if technician given, `UPDATE tickets SET assigned_to_user_id, assignment_status='pending_acceptance'`. Technician validated before the tx (active, role in CAN_FIELD_WORK, else 400). `notify` runs after commit.
- cancelDispatch (withTransaction): `SELECT ... FOR UPDATE`, 404 if none, `assertTransition(state,'cancel',{isDispatcher:true})`, `UPDATE ticket_dispatch SET state`, `UPDATE tickets SET assigned_to_user_id=NULL, assignment_status='unassigned'`; notify technician after commit.
- getDispatch: ticket_dispatch row + `stamps` (kind, lat, lng, accuracy_m, source, captured_at ordered by captured_at); 404 if no row.

## Ambiguities and decisions
- Brief: ON CONFLICT only updates scheduled_for. A blind upsert would let a re-dispatch clobber an in-flight job, so I added a FOR UPDATE pre-check: 409 unless existing state is scheduled or cancelled; the conflict update also resets state to 'scheduled' (revives a cancelled dispatch), and sets technician (a cancelled dispatch keeps no technician; a scheduled one keeps its own if none supplied).
- Brief's board row shape unspecified: I return t.* plus dispatch_* fields, avoiding id/created_at collisions with ticket_dispatch.
- Brief says POST returns nothing specific: returns 201 + the ticket_dispatch row. cancel returns 200 + row.
- Brief's step 3 uses ticket 1; I used #3 and #5 per instructions. Brief's POST-then-GET check expects `stamps: []`: confirmed.
- cancel notification type 'ticket_updated'; reason optional.
- ENVIRONMENT DISCREPANCY: backend/.env has NO JWT_SECRET (only PORT, NODE_ENV, DB_*), contrary to the instructions, so the server crashed on start. I did not edit .env; I started the server with a throwaway `JWT_SECRET=$(openssl rand -hex 32) node src/index.js` and killed it afterwards. `npm run dev` will fail for anyone until JWT_SECRET is added.
- Side effect: on server start the existing SLAMonitor auto-escalated tickets #1, #3, #5 (status now Escalated); this is pre-existing background behaviour. Test data left behind: ticket 3 has requires_onsite=true and a scheduled dispatch (no technician); ticket 5 has requires_onsite=true and a cancelled dispatch row.
- Brief's step 5 says `npm run check`; per instructions I ran biome only on my two new files (clean). Did not biome-write tickets.js/index.js (pre-existing style, aligned columns in index.js).

## Verification
npm test: 31 pass, 0 fail.

## Verbatim curl log (cookie jars in scratchpad; the `?`-URL was quoted in the actual shell command)
$ curl -c /private/tmp/claude-502/scratch/a.jar -X POST localhost:3001/api/auth/login -H Content-Type: application/json -d {"email":"agent@dispatchly.com","password":"password123"}
{"user":{"userId":3,"email":"agent@dispatchly.com","name":"Alex Agent","role":"agent","department":"Service Desk"}}
[HTTP 200]

$ curl -c /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/auth/login -H Content-Type: application/json -d {"email":"admin@dispatchly.com","password":"password123"}
{"user":{"userId":1,"email":"admin@dispatchly.com","name":"Admin User","role":"admin","department":"IT"}}
[HTTP 200]

$ curl -c /private/tmp/claude-502/scratch/t.jar -X POST localhost:3001/api/auth/login -H Content-Type: application/json -d {"email":"tech@dispatchly.com","password":"password123"}
{"user":{"userId":4,"email":"tech@dispatchly.com","name":"Taylor Technician","role":"technician","department":"Desktop Support"}}
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/dispatch
[]
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/dispatch/technicians
[{"id":3,"name":"Alex Agent","role":"agent","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.763Z","open_tickets":0,"current_ticket_id":null,"current_dispatch_state":null,"current_scheduled_for":null,"last_lat":null,"last_lng":null,"last_seen_at":null},{"id":5,"name":"Casey Specialist","role":"specialist","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.765Z","open_tickets":0,"current_ticket_id":null,"current_dispatch_state":null,"current_scheduled_for":null,"last_lat":null,"last_lng":null,"last_seen_at":null},{"id":4,"name":"Taylor Technician","role":"technician","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.764Z","open_tickets":1,"current_ticket_id":null,"current_dispatch_state":null,"current_scheduled_for":null,"last_lat":null,"last_lng":null,"last_seen_at":null}]
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/dispatch/suggest/3
{"suggested":null}
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/t.jar -X POST localhost:3001/api/tickets/3/dispatch -H Content-Type: application/json -d {}
{"error":"Insufficient permissions for this action"}
[HTTP 403]

$ curl -b /private/tmp/claude-502/scratch/t.jar localhost:3001/api/dispatch
{"error":"Insufficient permissions for this action"}
[HTTP 403]

$ curl -b /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/tickets/3/dispatch -H Content-Type: application/json -d {"technician_user_id":1}
{"error":"technician_user_id must be an active field technician"}
[HTTP 400]

$ curl -b /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/tickets/3/dispatch -H Content-Type: application/json -d {}
{"id":1,"ticket_id":3,"state":"scheduled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:54:55.911Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.911Z","updated_at":"2026-11-25T18:54:55.911Z"}
[HTTP 201]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/tickets/3/dispatch
{"id":1,"ticket_id":3,"state":"scheduled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:54:55.911Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.911Z","updated_at":"2026-11-25T18:54:55.911Z","stamps":[]}
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/tickets/5/dispatch -H Content-Type: application/json -d {"technician_user_id":4,"scheduled_for":"2026-12-01T09:00:00Z"}
{"id":2,"ticket_id":5,"state":"scheduled","technician_user_id":4,"scheduled_for":"2026-12-01T09:00:00.000Z","dispatched_at":"2026-11-25T18:54:55.927Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.927Z","updated_at":"2026-11-25T18:54:55.927Z"}
[HTTP 201]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/dispatch?state=scheduled&technician_id=4
[{"id":5,"requester_name":"Morgan Client","requester_email":"client@dispatchly.com","department":"Radiology","location":"Main Campus","type":"Incident","priority":"P2","category":"Software","title":"Medication dispensing software login failure","description":"Cannot log into the Pyxis dispensing cabinet software. Error: \"Authentication server unreachable\".","status":"Escalated","sla_minutes":240,"resolution_notes":null,"resolved_at":null,"closed_at":null,"created_at":"2026-06-23T18:24:04.838Z","updated_at":"2026-11-25T18:54:55.927Z","kb_article_id":null,"created_by_user_id":7,"assigned_to_user_id":4,"source":"portal","email_message_id":null,"email_from":null,"catalog_item_id":null,"assignment_status":"pending_acceptance","requires_onsite":true,"dispatch_state":"scheduled","technician_user_id":4,"technician_name":"Taylor Technician","scheduled_for":"2026-12-01T09:00:00.000Z","dispatched_at":"2026-11-25T18:54:55.927Z","en_route_at":null,"on_site_at":null,"work_complete_at":null,"sla":{"status":"Breached","minutesRemaining":-222991,"percentElapsed":100,"pct":200,"elapsedMinutes":223231,"isBusinessHours":false,"isPaused":false},"suggestedEscalationTeam":"Application Support Team"}]
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/dispatch/technicians
[{"id":3,"name":"Alex Agent","role":"agent","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.763Z","open_tickets":0,"current_ticket_id":null,"current_dispatch_state":null,"current_scheduled_for":null,"last_lat":null,"last_lng":null,"last_seen_at":null},{"id":5,"name":"Casey Specialist","role":"specialist","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.765Z","open_tickets":0,"current_ticket_id":null,"current_dispatch_state":null,"current_scheduled_for":null,"last_lat":null,"last_lng":null,"last_seen_at":null},{"id":4,"name":"Taylor Technician","role":"technician","current_status":"off_duty","current_status_since":"2026-11-25T18:54:45.764Z","open_tickets":2,"current_ticket_id":5,"current_dispatch_state":"scheduled","current_scheduled_for":"2026-12-01T09:00:00.000Z","last_lat":null,"last_lng":null,"last_seen_at":null}]
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/tickets/5/dispatch/cancel -H Content-Type: application/json -d {"reason":"customer rescheduled"}
{"id":2,"ticket_id":5,"state":"cancelled","technician_user_id":4,"scheduled_for":"2026-12-01T09:00:00.000Z","dispatched_at":"2026-11-25T18:54:55.927Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.927Z","updated_at":"2026-11-25T18:54:55.949Z"}
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar -X POST localhost:3001/api/tickets/5/dispatch/cancel -H Content-Type: application/json -d {"reason":"again"}
{"error":"Cannot cancel from state cancelled"}
[HTTP 409]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/tickets/5/dispatch
{"id":2,"ticket_id":5,"state":"cancelled","technician_user_id":4,"scheduled_for":"2026-12-01T09:00:00.000Z","dispatched_at":"2026-11-25T18:54:55.927Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.927Z","updated_at":"2026-11-25T18:54:55.949Z","stamps":[]}
[HTTP 200]

$ curl -b /private/tmp/claude-502/scratch/adm.jar localhost:3001/api/tickets/99/dispatch
{"error":"Ticket not found"}
[HTTP 404]


## Fix round 1
Changes: (1) revive path clears every per-visit column, resets dispatched_at, and DELETEs dispatch_stamps for the ticket in the same tx. RULING RECORDED: this is a deliberate, narrow exception to append-only stamps (design spec 4.3): a cancelled visit never yields a mileage claim, so nothing auditable is lost; scoped to the revive path only, no general stamp deletion exists. (2) getDispatch returns a trimmed shape (state, scheduled_for, dispatched_at, en_route_at, on_site_at, work_complete_at, closed_at, technician_name) for REQUESTER_ROLES. (3) cancel only clears the assignee when `assigned_to_user_id = dispatch.technician_user_id` (a NULL technician matches nothing; assignment_status untouched otherwise). (4) `next` -> `toState`. (5) Number.isInteger / digit-regex guards on technician_user_id and technician_id (arrays rejected) return 400. Biome run on both files; tickets.js now wrapped; the remaining warning (unused CAN_RESOLVE) is pre-existing.
Test setup done via SQL (test data now altered): stale stamp/travel columns seeded onto ticket 5's cancelled dispatch; ticket 5 created_by_user_id set to 7 (client); ticket 3 assigned to user 3 (accepted); ticket 3 dispatch now cancelled. Throwaway JWT_SECRET again.

### Verbatim output (a), (b), (c) and validation
```
=== (a) revive ticket 5: seed stale state first (SQL), then re-dispatch
INSERT 0 1
UPDATE 1
$ curl -b /private/tmp/claude-502/scratch/admin.jar -X POST localhost:3001/api/tickets/5/dispatch -H Content-Type: application/json -d {}
{"id":2,"ticket_id":5,"state":"scheduled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:59:20.256Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.927Z","updated_at":"2026-11-25T18:59:20.256Z"}
[HTTP 201]
   state   |         dispatched_at         | en_route_at | travel_km | chain_km | distance_method | work_performed | follow_up_required | distance_verified 
-----------+-------------------------------+-------------+-----------+----------+-----------------+----------------+--------------------+-------------------
 scheduled | 2026-11-25 12:59:20.256059-06 |             |           |          |                 |                | f                  | t
(1 row)

 stamps_for_5 
--------------
            0
(1 row)

=== (b) requester view: ticket 5 created by client? set creator to client (id 7) and add a stamp
UPDATE 1
INSERT 0 1
$ curl -b /private/tmp/claude-502/scratch/client.jar localhost:3001/api/tickets/5/dispatch
{"state":"scheduled","scheduled_for":null,"dispatched_at":"2026-11-25T18:59:20.256Z","en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"technician_name":null}
[HTTP 200]
$ curl -b /private/tmp/claude-502/scratch/admin.jar localhost:3001/api/tickets/5/dispatch
{"id":2,"ticket_id":5,"state":"scheduled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:59:20.256Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.927Z","updated_at":"2026-11-25T18:59:20.256Z","technician_name":null,"stamps":[{"kind":"depart","lat":1,"lng":1,"accuracy_m":null,"source":"gps","captured_at":"2026-11-25T18:59:20.325Z"}]}
[HTTP 200]
=== (c) agent assigned normally, technician-less dispatch, cancel
UPDATE 1
$ curl -b /private/tmp/claude-502/scratch/admin.jar -X POST localhost:3001/api/tickets/3/dispatch -H Content-Type: application/json -d {}
{"id":1,"ticket_id":3,"state":"scheduled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:59:20.367Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.911Z","updated_at":"2026-11-25T18:59:20.367Z"}
[HTTP 201]
$ curl -b /private/tmp/claude-502/scratch/admin.jar -X POST localhost:3001/api/tickets/3/dispatch/cancel -H Content-Type: application/json -d {"reason":"test"}
{"id":1,"ticket_id":3,"state":"cancelled","technician_user_id":null,"scheduled_for":null,"dispatched_at":"2026-11-25T18:59:20.367Z","dispatched_by_user_id":1,"en_route_at":null,"on_site_at":null,"work_complete_at":null,"closed_at":null,"travel_km":null,"travel_minutes":null,"prev_ticket_id":null,"chain_km":null,"straight_km":null,"distance_method":null,"distance_verified":true,"work_performed":null,"root_cause":null,"recommendations":null,"follow_up_required":false,"follow_up_notes":null,"customer_name":null,"customer_signed_at":null,"closeout_by_user_id":null,"created_at":"2026-11-25T18:54:55.911Z","updated_at":"2026-11-25T18:59:20.374Z"}
[HTTP 200]
 id | assigned_to_user_id | assignment_status 
----+---------------------+-------------------
  3 |                   3 | accepted
(1 row)

=== validation
$ curl -b /private/tmp/claude-502/scratch/admin.jar -X POST localhost:3001/api/tickets/3/dispatch -H Content-Type: application/json -d {"technician_user_id":"abc"}
{"error":"technician_user_id must be an integer"}
[HTTP 400]
$ curl -b /private/tmp/claude-502/scratch/admin.jar localhost:3001/api/dispatch?technician_id=1&technician_id=2
{"error":"technician_id must be an integer"}
[HTTP 400]
$ curl -b /private/tmp/claude-502/scratch/admin.jar localhost:3001/api/dispatch?technician_id=x
{"error":"technician_id must be an integer"}
[HTTP 400]
```
