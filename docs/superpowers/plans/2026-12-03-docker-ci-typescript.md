# Docker, CI and TypeScript Conversion Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One-command local stack (`docker compose up`), a GitHub Actions pipeline that runs unit and integration tests against a throwaway PostgreSQL on every push, and the whole project (backend + frontend) converted from JavaScript to strict TypeScript.

**Architecture:** One root `Dockerfile` (multi-stage: build the Vite frontend, then a Node 26 runtime that serves the API and the built frontend from Express). `docker-compose.yml` runs `db` (PostgreSQL 18) + `app`. The backend moves to ES modules and runs `.ts` files directly with Node 26's built-in type stripping — no build step; `tsc --noEmit` is the type gate. The frontend becomes `.ts/.tsx`, still built by Vite, with `tsc --noEmit` as its gate.

**Tech Stack:** Node 26 (native type stripping), TypeScript 5.x (`erasableSyntaxOnly`), Express 5, `pg`, `node:test`, React 19, React Router 7, Vite 8, Biome 2, Docker Compose, GitHub Actions.

**Spec:** User request 2026-12-03: (1) "A GitHub Actions workflow that runs your unit tests and your integration tests against a temporary PostgreSQL database on every push." (2) "A Dockerfile and docker-compose.yml so the whole app starts with one command." (3) "convert it to typescript totally from javascript." Decisions confirmed by the user: native Node type stripping (no build), `strict: true`, subagent-driven execution.

> **Amendment 2026-12-04 (user decision):** the backend switches from native type stripping to **compiled TypeScript** ("option 2"). Task 9 implements it and supersedes the backend parts of the Architecture line and of the first three Global Constraints below: production runs `tsc` output from `backend/dist/`; dev, tests, migrate and seed run `.ts` through `tsx`; `erasableSyntaxOnly` is dropped (enums etc. allowed). Everything else below still binds.

## Global Constraints

- Node `>=26`. Backend runs `.ts` source directly with `node` (type stripping); **no** `tsc` emit, no `dist/` for the backend, no `ts-node`/`tsx`.
- TypeScript syntax must be erasable: no `enum`, no runtime `namespace`, no constructor parameter properties, no `import x = require()`. Use union types / `as const` objects.
- Backend tsconfig: `"strict": true`, `"noEmit": true`, `"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"target": "es2024"`, `"allowImportingTsExtensions": true`, `"verbatimModuleSyntax": true`, `"erasableSyntaxOnly": true`, `"skipLibCheck": true`. Relative imports carry the `.ts` extension. Type-only imports use `import type`.
- Frontend tsconfig: `"strict": true`, `"noEmit": true`, `"jsx": "react-jsx"`, `"module": "esnext"`, `"moduleResolution": "bundler"`, `"allowImportingTsExtensions": true`, `"skipLibCheck": true`.
- No `any` except at an untyped third-party boundary, each with a one-line comment saying why. `// @ts-ignore` / `@ts-expect-error` / `@ts-nocheck` are not allowed in the final state.
- Behaviour must not change: same routes, same responses, same SQL. Conversion tasks are refactors; the test suites are the proof.
- New dependencies allowed — and no others: backend dev `typescript`, `@types/node`, `@types/express`, `@types/pg`, `@types/jsonwebtoken`, `@types/cookie-parser`, `@types/cors`, `@types/nodemailer`, `@types/mailparser`, `@types/node-cron` (only if `node-cron` ships no types); frontend dev `typescript`, `@types/react`, `@types/react-dom`. Pin to the current latest major.
- Never read, print or copy `backend/.env` or any secret. Docker and CI use their own throwaway credentials.
- Do not push, open PRs, or change git remotes.
- After every task: `cd backend && npm test && npm run test:int` (integration against the compose DB, see Task 1) and `cd frontend && npm run build` stay green; `npx biome lint` error count stays 0.

## Review Focus

1. **Secure cookie on plain HTTP** — in compose, the app runs with `NODE_ENV=production` on `http://localhost:3001`; the session cookie must still be accepted (Safari rejects `Secure` cookies on http). Task 1 test.
2. **ESM load order** — `testkit` must set `DB_NAME`/`JWT_SECRET` before `db/pool` and `middleware/auth` are evaluated; ES `import` hoisting breaks the current "set env then require" pattern. Task 4 check.
3. **Migration runner after ESM** — `migrate.ts` loads migration files dynamically; `require(path)` must become `await import(pathToFileURL(path).href)`, and migrations still run in filename order inside a transaction. Task 4 test.
4. **SPA fallback must not swallow the API** — an unknown `/api/...` path still returns the API's JSON 404, and `GET /tickets/12` serves `index.html`. Task 1 test.
5. **Typed request users** — `req.user` must be typed once (module augmentation of Express `Request`), not cast per handler; a handler that reads `req.user.role` before `requireAuth` must fail to typecheck. Task 6 check.

---

### Task 1: Docker image, compose stack, and a green integration harness

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `backend/int/app.int.test.js`
- Modify: `backend/src/app.js` (serve built frontend), `backend/src/controllers/authController.js` (cookie `secure` flag), `backend/.env.example`, `README.md` (Docker + local integration tests section)

**Interfaces:**
- Produces:
  - `docker-compose.yml` services: `db` = `postgres:18-alpine`, env `POSTGRES_USER=dispatchly`, `POSTGRES_PASSWORD=dispatchly`, `POSTGRES_DB=dispatchly`, healthcheck `pg_isready -U dispatchly`, named volume mounted at `/var/lib/postgresql`, host port `5433:5432`. `app` = built from root `Dockerfile`, env `DB_HOST=db DB_PORT=5432 DB_NAME=dispatchly DB_USER=dispatchly DB_PASSWORD=dispatchly NODE_ENV=production COOKIE_SECURE=false PORT=3001 JWT_SECRET=${JWT_SECRET:?…}` (read from a root `.env`; the error text tells the user to set it), `depends_on: db: condition: service_healthy`, port `3001:3001`, command runs migrations then starts the server.
  - `Dockerfile` stages: `web` (`node:26-alpine`, `npm ci` + `npm run build` in `frontend/`) → runtime (`node:26-alpine`, `npm ci --omit=dev` in `backend/`, copy backend source and `frontend/dist`, `USER node`, `EXPOSE 3001`).
  - `app.js`: when `FRONTEND_DIST` (default `../../frontend/dist` resolved from `src/`) exists, `express.static(dist)` plus a GET fallback that serves `index.html` for any path **not** starting with `/api/` or `/health`; registered after the API routes and before the error handler. Unknown `/api/*` paths get `404 { error: 'Not found' }` JSON.
  - `authController.js` cookie `secure` = `process.env.COOKIE_SECURE !== undefined ? process.env.COOKIE_SECURE === 'true' : process.env.NODE_ENV === 'production'`.
  - Local integration runs: `docker compose up -d db` then `DB_HOST=localhost DB_PORT=5433 DB_USER=dispatchly DB_PASSWORD=dispatchly npm run test:int` (testkit creates `dispatchly_test` with that role, which owns the cluster in the container). Documented in README.

- [ ] **Step 1: Start the DB** — `docker compose up -d db`; wait for healthy.
- [ ] **Step 2: Run the existing harness test** — `cd backend && DB_HOST=localhost DB_PORT=5433 DB_USER=dispatchly DB_PASSWORD=dispatchly npm run test:int`. Expected: PASS (it has never run). Fix the testkit only if it fails, and say what you fixed.
- [ ] **Step 3: Write failing test** `int/app.int.test.js`:

```js
test('unknown /api path returns API 404 JSON, SPA path serves index.html', async () => {
  // build a minimal dist dir in a temp folder: index.html containing 'SPA-SHELL'; set FRONTEND_DIST before createApp()
  const api404 = await fetch(`${base}/api/does-not-exist`);
  assert.equal(api404.status, 404);
  assert.match(api404.headers.get('content-type'), /json/);
  const spa = await fetch(`${base}/tickets/12`);
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /SPA-SHELL/);
});
test('COOKIE_SECURE=false with NODE_ENV=production sets a non-Secure session cookie', async () => {
  // set env, log in, assert set-cookie header lacks '; Secure'
});
```

- [ ] **Step 4: Run** — Expected: FAIL.
- [ ] **Step 5: Implement** `app.js`, `authController.js`, `Dockerfile`, `.dockerignore` (exclude `**/node_modules`, `**/.env*` except `.env.example`, `.git`, `backend/uploads`, `brag-output*`, `.superpowers`, `.claude`, `docs`), `docker-compose.yml`, README section.
- [ ] **Step 6: Verify** — `npm test`; the integration command above (all PASS); `docker compose build`; `JWT_SECRET=$(openssl rand -hex 32) docker compose up -d`; `curl -s localhost:3001/health` → `"db":"connected"`; `curl -s localhost:3001/ | grep -c 'id="root"'` → 1; then `docker compose down` (keep the volume).
- [ ] **Step 7: Commit** `feat(docker): Dockerfile and compose stack; serve built frontend from Express`

### Task 2: Route smoke test (safety net for the conversion)

**Files:**
- Create: `backend/int/smoke.int.test.js`

**Interfaces:**
- Consumes: testkit (`resetDb`, `startTestApp`, `createUser`, `loginAs`, `api`, `insertTicket`).
- Produces: a test that, logged in as `admin`, calls every parameterless `GET` route the app mounts and asserts `status < 500` for each, plus a ticket lifecycle as `agent`: create (201) → get (200) → comment (201) → PATCH status `Resolved` (200) → convert-to-kb (201) → `GET /api/kb/:id` (200); and as `client`: `GET /api/tickets` returns only own tickets.

- [ ] **Step 1: Write the test.** The parameterless GET list is fixed in the test as an array literal (read it from `backend/src/routes/*.js`): `/api/auth/me`, `/api/users`, `/api/users/staff`, `/api/tickets`, `/api/kb`, `/api/dashboard`, `/api/dashboard/analytics`, `/api/dashboard/business-hours`, `/api/dashboard/sla-definitions`, `/api/notifications`, `/api/catalog`, `/api/oncall`, `/api/problems`, `/api/changes`, `/api/departments`, `/api/departments/teams`, `/api/departments/org-chart`, `/api/departments/hierarchy`, `/api/skills`, `/api/agent-status/board`, `/api/agent-status/summary`, `/api/agent-status/schedules` — add any other parameterless GET you find, remove any that does not exist.
- [ ] **Step 2: Run** the integration command — Expected: PASS against today's JS code (this test pins current behaviour; if a route 500s today, report it as DONE_WITH_CONCERNS with the route and error instead of changing app code).
- [ ] **Step 3: Commit** `test: route smoke and ticket lifecycle integration tests`

### Task 3: GitHub Actions CI

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: workflow `CI`, `on: push` (all branches) and `pull_request`, `concurrency` cancelling superseded runs per ref. Jobs:
  - `backend` — `ubuntu-latest`; `services.postgres`: `postgres:18-alpine`, env `POSTGRES_USER/PASSWORD/DB = dispatchly`, port `5432:5432`, health options `--health-cmd "pg_isready -U dispatchly" --health-interval 5s --health-timeout 5s --health-retries 10`; `defaults.run.working-directory: backend`; steps: checkout, `actions/setup-node` (node `26`, npm cache keyed on `backend/package-lock.json`), `npm ci`, `npx biome lint ./src`, `npm test`, `npm run test:int` with env `DB_HOST=localhost DB_PORT=5432 DB_USER=dispatchly DB_PASSWORD=dispatchly`.
  - `frontend` — checkout, setup-node 26 (cache on `frontend/package-lock.json`), `npm ci`, `npx biome lint ./src`, `npm run build`.
  - `docker` — `needs: [backend, frontend]`; `docker build .` (no push).
  - Action versions: the current latest major of `actions/checkout` and `actions/setup-node` (check with `gh api repos/actions/checkout/releases/latest --jq .tag_name` and the same for `setup-node`).
- [ ] **Step 1: Write** the workflow.
- [ ] **Step 2: Validate** — YAML parses (`python3 -I -c "import yaml,sys;yaml.safe_load(open(sys.argv[1]))" .github/workflows/ci.yml`, or `npx --yes yaml-lint`); if `actionlint` is installed run it. Then run every job's commands locally in order (backend against the compose DB on 5433, frontend build, `docker build .`) — all PASS.
- [ ] **Step 3: Commit** `ci: GitHub Actions for lint, unit, integration (Postgres service) and docker build`

### Task 4: Backend to ES modules + `.ts` files (runtime switch, types not yet gated)

**Files:**
- Rename: every `backend/src/**/*.js`, `backend/migrations/*.js`, `backend/testkit/index.js`, `backend/int/*.js` → `.ts`. Delete `backend/knexfile.js` and `backend/src/config/db.js` (deprecated shims nothing imports — grep to confirm).
- Create: `backend/tsconfig.json` (values in Global Constraints; `include`: `src`, `migrations`, `testkit`, `int`), `backend/testkit/env.ts`
- Modify: `backend/package.json` (`"type": "module"`, `main`, every script path `.js`→`.ts`, test globs `src/**/*.test.ts` and `int/**/*.int.test.ts`, add `"typecheck": "tsc --noEmit"`, dev deps per Global Constraints), `Dockerfile`/`docker-compose.yml` command paths, `.github/workflows/ci.yml` (no typecheck gate yet), `biome.json` if needed.

**Interfaces:**
- Produces: the same modules as ES modules with named exports matching today's `module.exports` keys (e.g. `export { createApp }`, `export default pool` for `db/pool.ts` — and update every importer). `migrateUp(pool)` unchanged in behaviour; migrations export `up`/`down` as named exports and are loaded with `await import(pathToFileURL(file).href)`. `__dirname` → `import.meta.dirname`. `require('dotenv').config()` → `import 'dotenv/config'`. Lazy `require` calls inside functions (e.g. `skillsRouter`, `skillController`, `dashboardController`, `emailPoller`) become top-level imports unless that creates an import cycle — in that case use `await import()` and say which in the report.
  - Testkit env ordering (Review Focus 2): move the env assignment into `testkit/env.ts` imported **first** by `testkit/index.ts` (ESM evaluates imports in order, so `env.ts` runs before `db/pool.ts`).
  - Types are allowed to be incomplete in this task: annotate only what Node needs to run; `npm run typecheck` may fail. Do not add `any` to silence it — later tasks type each area.
- [ ] **Step 1: Run** all suites on the JS baseline and record counts.
- [ ] **Step 2: Convert** (rename with `git mv` so history follows).
- [ ] **Step 3: Verify** — `npm test` and the integration command pass with the same test counts; `node src/db/migrate.ts status` against the compose DB lists all 22 migrations applied; `docker compose build && docker compose up -d` boots and `/health` is OK; `npx biome lint ./src` 0 errors.
- [ ] **Step 4: Commit** `refactor(backend): ES modules and .ts sources run by Node type stripping`

### Task 5: Backend types — foundation, services and utilities

**Files:**
- Create: `backend/src/types.ts` (shared domain types)
- Modify: `backend/src/config/*.ts`, `backend/src/db/*.ts`, `backend/src/middleware/*.ts`, `backend/src/utils/*.ts`, `backend/src/services/*.ts`, their `*.test.ts`

**Interfaces:**
- Produces in `types.ts`: `Role` (union of the 7 role strings, derived from `ROLES` declared `as const`), `TicketStatus`, `TicketPriority`, `TicketType`, `AuthUser` (`{ userId: number; email: string; name: string; role: Role; department: string | null; iat?: number; exp?: number }`), row types used by these files (`UserRow`, `TicketRow`, …) with columns typed from the migrations, `Db = pg.Pool | pg.PoolClient`.
  - Express augmentation (Review Focus 5) in `types.ts`: `declare global { namespace Express { interface Request { user?: AuthUser } } }` — a type-only declaration, erasable and allowed. Plus `authed(req: Request): AuthUser` that throws a 401-shaped error if `req.user` is missing, for controllers in Task 6.
  - `pool.query<Row>()` generics for typed rows; no `any` (Global Constraints).
- [ ] **Step 1:** `npx tsc --noEmit 2>&1 | grep -E 'src/(config|db|middleware|utils|services|types)'` (in `backend/`) — record the error count.
- [ ] **Step 2: Type** these directories until that grep is empty.
- [ ] **Step 3: Verify** suites pass with unchanged counts; biome 0 errors.
- [ ] **Step 4: Commit** `refactor(backend): strict types for config, db, middleware, utils and services`

### Task 6: Backend types — controllers, routes, app, migrations, seed, tests; turn on the gate

**Files:**
- Modify: `backend/src/controllers/*.ts`, `backend/src/routes/*.ts`, `backend/src/app.ts`, `backend/src/index.ts`, `backend/migrations/*.ts`, `backend/src/db/seed.ts`, `backend/testkit/*.ts`, `backend/int/*.ts`, `backend/src/**/*.test.ts`, `.github/workflows/ci.yml` (add `npm run typecheck` to the backend job before tests)

**Interfaces:**
- Consumes: `types.ts`, `authed()` (Task 5).
- Produces: `npm run typecheck` exits 0 for the whole backend. Handlers typed as Express `RequestHandler` (or `(req: Request, res: Response, next: NextFunction)`); `req.params`/`req.query`/`req.body` read through the code's existing checks, typed as `unknown` and narrowed there — no behaviour change.
- [ ] **Step 1:** record `npx tsc --noEmit` error count.
- [ ] **Step 2: Type** everything until it is 0. No `any`, no `@ts-*` comments (Global Constraints).
- [ ] **Step 3: Verify** `npm run typecheck && npm test && <integration command>` all pass; biome 0 errors.
- [ ] **Step 4: Commit** `refactor(backend): strict types for controllers, routes and tests; typecheck in CI`

### Task 7: Frontend to TypeScript

**Files:**
- Rename: `frontend/src/**/*.jsx` → `.tsx`, `*.js` → `.ts` (delete `frontend/src/services/api.js` if nothing imports it — deprecated stub; delete `frontend/postcss.config.js` / `frontend/tailwind.config.js` only if the build proves Tailwind v4 via `@tailwindcss/vite` ignores them); `frontend/vite.config.js` → `vite.config.ts`; `index.html` entry `src/main.tsx`.
- Create: `frontend/tsconfig.json` (values in Global Constraints, `include: ["src", "vite.config.ts"]`), `frontend/src/types.ts` (API response shapes the pages use: `Ticket`, `Sla`, `User`, `KbArticle`, `Problem`, `Change`, … — fields as the backend returns them), `frontend/src/vite-env.d.ts` (`/// <reference types="vite/client" />`)
- Modify: `frontend/package.json` (`"typecheck": "tsc --noEmit"`, `"build": "tsc --noEmit && vite build"`, dev deps), `Dockerfile` if paths change.

**Interfaces:**
- Produces: typed loaders/actions (`LoaderFunctionArgs`, `ActionFunctionArgs` from `react-router-dom`), `useLoaderData<typeof loader>()` where used, typed component props, `AuthContext` value type exported from `context/AuthContext.tsx`.
- [ ] **Step 1: Convert and type** until `npx tsc --noEmit` is 0 errors.
- [ ] **Step 2: Verify** `npm run build` passes; biome 0 errors; with the compose stack running (`docker compose up -d --build`), seed it (`docker compose run --rm app node src/db/seed.ts`), log in as `admin@dispatchly.com` / `password123` and open Dashboard, Tickets, a ticket, KB, Catalog, Org, Schedules, SLA settings in a browser — no console errors.
- [ ] **Step 3: Commit** `refactor(frontend): convert to strict TypeScript`

### Task 8: Docs and paused-plan follow-up

**Files:**
- Modify: `README.md` (Tech Stack: TypeScript; scripts incl. `typecheck`; Docker quick start; CI badge for `RidwanSiddique/Dispatchly`), `AGENTS.md` only if it documents commands, `docs/superpowers/plans/2026-11-19-itsm-must-haves.md` (one note under Global Constraints: "Since 2026-12-03 the codebase is TypeScript/ESM: every `.js` path in this plan means `.ts`, tests are `*.test.ts` / `*.int.test.ts`, and the test harness from Task 0.1 already exists — skip Task 0.1.")
- [ ] **Step 1: Write** the doc changes.
- [ ] **Step 2: Verify** every command the README shows runs as written (compose up, seed, tests, typecheck).
- [ ] **Step 3: Commit** `docs: TypeScript, Docker and CI`

### Task 9: Switch the backend to compiled TypeScript (`tsc` → `dist/`)

**Files:**
- Create: `backend/tsconfig.build.json`
- Modify: `backend/tsconfig.json`, `backend/package.json`, `backend/src/db/migrate.ts`, `backend/src/app.ts` (frontend dist path), `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.github/workflows/ci.yml`, `README.md`, `backend/src/security.test.ts` (the JWT-guard child process), anything else that runs `.ts` with plain `node`

**Interfaces:**
- Produces:
  - `backend/tsconfig.json` (editor + typecheck, all sources incl. tests): drop `noEmit`, `allowImportingTsExtensions` and `erasableSyntaxOnly`; add `"rewriteRelativeImportExtensions": true` (so existing `./x.ts` import specifiers compile to `./x.js` — do not rewrite import lines), `"outDir": "dist"`, `"rootDir": "."`, `"sourceMap": true`; keep `strict`, `module`/`moduleResolution` `nodenext`, `target` `es2024`, `verbatimModuleSyntax`, `skipLibCheck`. `npm run typecheck` = `tsc --noEmit -p tsconfig.json`.
  - `backend/tsconfig.build.json`: extends `tsconfig.json`, `include` only `src` and `migrations`, `exclude` `**/*.test.ts`; emits `dist/src/**` and `dist/migrations/**`. `npm run build` = `tsc -p tsconfig.build.json`.
  - `package.json` scripts: `start` = `node dist/src/index.js`; `dev` = `tsx watch src/index.ts`; `migrate`/`migrate:down`/`migrate:status`/`seed` = `tsx src/db/...ts` (dev); `test` = `node --import tsx --test 'src/**/*.test.ts'`; `test:int` keeps its `DB_NAME=…` prefix and becomes `node --import tsx --test --test-concurrency=1 'int/**/*.int.test.ts'`. Dev deps: add `tsx` (latest major); remove `nodemon` (replaced by `tsx watch`). `main` → `dist/src/index.js`.
  - `migrate.ts`: discover migration files by the extension the runner itself was loaded with (`path.extname(import.meta.filename)` → `.ts` under tsx, `.js` from `dist/`), keep loading with `import(pathToFileURL(...))`, keep the `schema_migrations` `.js` names (when running compiled `.js` the mapping is the identity). `migrate status` must list the same 22 applied from both `tsx src/db/migrate.ts status` and `node dist/src/db/migrate.js status`.
  - `app.ts`: the default frontend dist path must resolve to `frontend/dist` from both `src/` (tsx) and `dist/src/` (compiled) — e.g. walk up to the directory containing `package.json`, or require `FRONTEND_DIST` in Docker (compose/Dockerfile set it explicitly) and keep a correct dev default. The Task 1 SPA test must still pass.
  - Docker: backend build stage (`npm ci` + `npm run build`) → runtime stage (`npm ci --omit=dev`, copy `backend/dist` + `package*.json`, the built frontend), `CMD`/compose command `node dist/src/db/migrate.js up && node dist/src/index.js`. `.dockerignore` excludes `backend/dist`.
  - CI backend job: lint → `npm run typecheck` → `npm run build` → `npm test` → `npm run test:int`.
  - README: scripts table/commands updated (build, start from dist, dev via tsx); remove the "Node runs .ts directly" wording.
  - `.gitignore` already ignores `dist/` — confirm it covers `backend/dist`.
- [ ] **Step 1:** Record baseline: `npm run typecheck`, `npm test` (8), `npm run test:int` (6), `migrate status` (22).
- [ ] **Step 2:** Implement.
- [ ] **Step 3: Verify** — `npm run typecheck` 0 errors; `npm run build` emits `dist/src/index.js` and `dist/migrations/001_create_tickets.js`; `node dist/src/db/migrate.js status` and `npx tsx src/db/migrate.ts status` both list 22 applied against the compose DB; `npm test` 8/8 and `npm run test:int` 6/6; a tiny proof that non-erasable syntax is now allowed (e.g. temporarily add `enum E { A }` to a throwaway file under `src/`, run `npm run typecheck && npm run build`, then delete it); `docker compose build` + `up -d` → `/health` connected, `/` serves the SPA, login works via curl; biome 0 errors.
- [ ] **Step 4:** No commit (user instruction).
