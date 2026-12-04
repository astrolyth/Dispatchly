# Dispatchly — ITIL-Aligned IT Service Desk

[![CI](https://github.com/RidwanSiddique/Dispatchly/actions/workflows/ci.yml/badge.svg)](https://github.com/RidwanSiddique/Dispatchly/actions/workflows/ci.yml)

Full-stack incident & knowledge base management system built with React 19, Node.js/Express 5, and PostgreSQL. The whole codebase is TypeScript.

## Features
- **Ticket Intake & Classification** — Incident vs. Service Request, P1–P4 priority, department/location tracking
- **Live SLA Engine** — On Track / At Risk / Breached status with countdown, per priority tier (P1=1h, P2=4h, P3=8h, P4=72h)
- **Triage & Escalation Workflow** — Status pipeline (New → In Progress → Escalated → Resolved → Closed), category-based Tier 2 team routing
- **Knowledge Base** — Convert resolved tickets to searchable KB articles with tags, symptoms, and resolution steps
- **Dashboard** — SLA health, open ticket breakdown by priority/status/category, average resolution time

## Tech Stack
- **Frontend**: React 19, React Router v7, Tailwind CSS v4 (`@tailwindcss/vite`), date-fns, Vite 8, strict TypeScript
- **Backend**: Node.js 26 (ES modules), strict TypeScript compiled by `tsc` to `backend/dist/` (`tsx` for dev and tests), Express 5, node-postgres (`pg`)
- **Database**: PostgreSQL 18 (required) — migrations run via a lightweight custom `pg`-based runner (no ORM)
- **Tooling**: Biome (lint + format), `tsc` type checking and build, Docker, GitHub Actions CI (lint, typecheck, build, unit + integration tests, frontend build, Docker build)

## Getting Started

### Prerequisites
- Node.js 26+ and npm 10+
- PostgreSQL 18 (required) — this is the only supported/maintained version; older releases are not supported

### 1. Database setup

If you don't already have PostgreSQL installed, install and start **PostgreSQL 18**:

```bash
# macOS (Homebrew)
brew install postgresql@18
brew services start postgresql@18

# Ubuntu/Debian
sudo apt install postgresql-18
sudo systemctl enable --now postgresql
```

Confirm the server is running and on the expected version:

```bash
psql --version          # should report 18.x
pg_isready              # should report "accepting connections"
```

Create the application role and database. The defaults in `.env.example` use the `postgres`
role — create a dedicated role/password instead and update `.env` to match if you prefer:

```bash
# Create the database (uses your current OS user by default)
createdb dispatchly

# Optional: create a dedicated role with a password
psql -d dispatchly -c "CREATE ROLE dispatchly WITH LOGIN PASSWORD 'yourpassword';"
psql -d dispatchly -c "GRANT ALL PRIVILEGES ON DATABASE dispatchly TO dispatchly;"
psql -d dispatchly -c "ALTER SCHEMA public OWNER TO dispatchly;"
```

The schema itself is created later by the migrations (`npm run migrate` in the Backend step).

### 2. Backend
```bash
cd backend
npm install
cp .env.example .env
# Edit .env with your DB credentials
npm run migrate       # applies all pending migrations (via tsx)
npm run seed          # loads demo data
npm run dev           # tsx watch, starts on http://localhost:3001
npm run typecheck     # tsc --noEmit -p tsconfig.json (sources + tests)
npm test              # unit tests (node --test with tsx)
npm run build         # tsc -p tsconfig.build.json → dist/
npm start             # runs the compiled server: node dist/src/index.js
```

### 3. Frontend
```bash
cd frontend
npm install
npm run dev           # starts on http://localhost:5173
npm run typecheck     # tsc --noEmit
npm run build         # typecheck + production build
```

The frontend proxies `/api/*` to the backend automatically.

## Docker

```bash
# Full stack (app + Postgres). JWT_SECRET is required. Create a root .env (git-ignored) once,
# from the repo root, so every later `docker compose` command reuses the same secret:
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d --build
# Alternative: pass it inline, e.g. JWT_SECRET=... docker compose up -d --build. A new value each run
# logs everyone out, and a later bare `docker compose up` without it recreates the app with no secret (it exits).
curl -s localhost:3001/health        # set APP_PORT to use another host port
docker compose exec app node dist/src/db/seed.js   # optional demo data
docker compose down                  # keeps the pgdata volume
```

The app image builds the frontend and serves it from Express, so http://localhost:3001 is the whole app.
The app port is published on 127.0.0.1 only (it runs with `COOKIE_SECURE=false`), so it is not reachable from other machines.

### Integration tests (local)

The integration suite needs a Postgres role that can create databases; the compose `db` service provides one on port 5433
(no `JWT_SECRET` needed when you only start `db`):

```bash
docker compose up -d db
cd backend
DB_HOST=localhost DB_PORT=5433 DB_USER=dispatchly DB_PASSWORD=dispatchly npm run test:int
```

## Database Migrations
Migrations target **PostgreSQL 18** and are TypeScript ES modules exporting `up(client)` /
`down(client)`, executed by a custom `pg`-based runner (`backend/src/db/migrate.ts`) — no
Knex/ORM. Applied migrations are tracked in a `schema_migrations` table (names keep their original `.js`
suffix; the runner maps each `.ts` file to that name so databases migrated before the TypeScript switch stay in sync). Files live in
`backend/migrations/` and run in alphabetical (i.e. numeric-prefix) order:
`001`–`022` currently, from `001_create_tickets.ts` through `022_rbac_permissions.ts`.

```bash
cd backend
npm run migrate          # apply all pending migrations
npm run migrate:down     # roll back the last applied migration
npm run migrate:status   # list applied / pending migrations
node dist/src/db/migrate.js up   # compiled runner (after npm run build; what Docker runs)
```

## API Endpoints

### Tickets
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/tickets` | List tickets (filterable) |
| POST | `/api/tickets` | Create ticket |
| GET | `/api/tickets/:id` | Get ticket with comments + escalations |
| PATCH | `/api/tickets/:id` | Update ticket fields |
| POST | `/api/tickets/:id/escalate` | Escalate to Tier 2 |
| POST | `/api/tickets/:id/comments` | Add comment |
| POST | `/api/tickets/:id/convert-to-kb` | Convert resolved ticket to KB article |

### Knowledge Base
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/kb` | List KB articles (searchable) |
| POST | `/api/kb` | Create article |
| GET | `/api/kb/:id` | Get article |
| PATCH | `/api/kb/:id` | Update article |
| DELETE | `/api/kb/:id` | Delete article |

### Dashboard
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/dashboard` | Aggregated stats |

## Linting & Formatting
Both `backend` and `frontend` use [Biome](https://biomejs.dev/) (config in `biome.json`):

```bash
npm run lint     # report lint issues
npm run format   # auto-format ./src in place
npm run check    # combined lint + format check
```
