# Operations Web UI — implementation record

Companion to [`SPEC.md`](./SPEC.md) + [`PLAN.md`](./PLAN.md). Living status for
**Phase 1** (Auth + Dashboard); update as work lands.

- **Branch:** `feat/initial-implementation` (working tree; nothing committed yet).
- **Baseline before Phase 1:** 122 TS / 103 Python.

## Phase 1 task status

| # | Task | Status |
|---|------|--------|
| T1 | Frontend scaffold + build wiring | ✅ done |
| T2 | Worker serves the SPA (opt-in) | ✅ done |
| T3 | UI config + env parsing | ✅ done |
| T4 | Google sign-in + session + allowlist guard | ✅ done (review checkpoint) |
| T5 | `/api/health` + activity buffer | ✅ done |
| T6 | Dashboard page | ✅ done |
| T7 | main.ts wiring + worker image build | ✅ done |

**Phase 1 complete.** `make verify` green: 158 TS / 103 Python.

## What landed

### T1 — Frontend scaffold + build wiring
- `web/` Vite + React 18 + TS SPA: `index.html`, `vite.config.ts` (root=web,
  build→`web/dist`, dev proxy `/api`+`/auth`→:8080), `tsconfig.json` (DOM+JSX,
  separate from the worker's Node-only tsconfig), `src/main.tsx`, `src/App.tsx`
  (placeholder shell), `src/test-setup.ts`, `src/App.test.tsx`.
- `vitest.config.ts` → two projects: `node` (`tests/**`) + `web` (jsdom,
  `web/src/**/*.test.tsx`). `npm test` runs both.
- `package.json`: `+build:web` (`tsc -p web/tsconfig.json && vite build`),
  `+dev:web`; `typecheck` now also runs `tsc -p web/tsconfig.json`.
- `eslint.config.js`: ignore `web/dist/`. `.gitignore`: ignore `web/dist/`.
- Deps: react, react-dom, @tanstack/react-query (runtime — only `web/dist`
  static output ships, not these); vite@6, @vitejs/plugin-react@4 (pinned to v4
  for Vite-6/vitest-3 peer compat), @testing-library/{react,jest-dom,user-event},
  jsdom, @types/react(-dom)@18 (dev).
- **Verified:** `make verify` green — 123 TS (18 files, incl. `|web|`) / 103 Py,
  typecheck + lint clean. `npm run build:web` emits `web/dist/index.html`.

### T2 — Worker serves the SPA (opt-in)
- `src/ui/app.ts` `mountUi(app, { distDir })` — registers `@fastify/static`
  serving `web/dist` at `/`, with a `setNotFoundHandler` SPA fallback that
  returns `index.html` for non-backend GETs and JSON-404s `/api`, `/auth`,
  `/healthz`. Opt-in: only invoked from `main.ts` when the UI is enabled (T7).
- Dep: `@fastify/static@9`.
- Tests: `tests/ui/app.test.ts` (5) — root serves index, assets serve, deep-link
  fallback, `/api` 404s as JSON not SPA, and no-mountUi → no root route.
- **Checkpoint passed:** UI-disabled default adds no `/` route; `/healthz`
  untouched (excluded from fallback). **Verified:** `make verify` green, 128 TS.

### T3 — UI config + env parsing
- `src/ui/config.ts` `loadUiConfig(env, { defaultAllowedEmails })` → `UiConfig`
  or `null` (disabled). Vars: `GST_UI_ENABLED`, `GST_UI_OAUTH_CLIENT_ID/SECRET`,
  `GST_UI_SESSION_SECRET` (≥32 chars), `GST_UI_PUBLIC_URL` (valid URL; trailing
  slash trimmed), `GST_UI_ALLOWED_EMAILS` (CSV, trimmed+lowercased, defaults to
  the watched account). Derives `oauth.redirectUri = ${publicUrl}/auth/callback`.
  Enabled-but-incomplete → throws naming every missing/invalid var.
- Explicit presence checks rather than zod messages (zod v4's
  "expected string, received undefined" buried the var names).
- Tests: `tests/ui/config.test.ts` (8). **Verified:** `make verify` green, 136 TS.

### T4 — Google sign-in + session + allowlist guard
- `src/ui/auth.ts`: `registerAuth(app, config, deps?)` wires `@fastify/cookie`
  (signing secret), `@fastify/rate-limit` (global:false; 20/min on
  `/auth/callback`), `@fastify/oauth2` (`oauth2Google`, Google config, scope
  openid/email/profile, `startRedirectPath=/auth/login`). `/auth/callback`
  exchanges code → userinfo → allowlist check → signed session cookie → redirect
  `/`; `/auth/logout` clears it. `makeRequireSession(config)` guards `/api/*`.
- Session = stateless signed cookie (`gst_session`), payload `{email, exp}`
  base64url-encoded, HMAC-signed by @fastify/cookie. 12h TTL.
- Token-exchange + userinfo are injectable (`AuthDeps`) → unit-tested without
  Google; defaults wire @fastify/oauth2 + the real userinfo endpoint.
- Deps: `@fastify/oauth2@8`, `@fastify/cookie@11`, `@fastify/rate-limit@10`.
- Tests: `tests/ui/auth.test.ts` (12) — payload round-trip, login redirect,
  callback allow/reject/unverified, guard missing/valid/expired/tampered, logout.
- **Verified:** `make verify` green, 148 TS.

#### Security properties (checkpoint review)
- Cookie flags: `Secure` + `HttpOnly` + `SameSite=Lax` + `Path=/`; signed.
- Allowlist enforced at **both** callback (issue) and guard (every request),
  case-insensitive; unverified Google emails rejected (403).
- Expiry checked on every guarded request; tampered signature → 401.
- No secrets logged. Client secret/session secret only read from env (T3).

### T5 — /api/health + activity buffer
- `src/ui/activity.ts` `ActivityBuffer(capacity=200)`: `record()` (evicts oldest
  past cap), `recent(n?)` (most-recent-first). `ActivityEntry` = messageId,
  modelVersion, proposed, applied, dryRun, at (ISO).
- `src/ui/routes/health.ts` `registerHealthRoutes(app, deps, guard)`:
  `GET /api/health` = `HealthSnapshot` + notificationKind + dryRun +
  recentActivity (last 50), behind the session guard. `snapshot` injected
  (reuses the worker's HealthProvider); route stays decoupled from auth config.
- Tests: `tests/ui/activity.test.ts` (4), `tests/ui/health.test.ts` (2 — 401
  unauthed, merged JSON authed). **Verified:** `make verify` green, 154 TS.

### T6 — Dashboard page
- `web/src/api/client.ts` — typed `fetchHealth()` (`credentials: include`),
  `HealthResponse`/`ActivityEntry`, `UnauthorizedError` on 401.
- `web/src/pages/Dashboard.tsx` (+`.css`) — React Query polling `/api/health`
  every 5s; stat cards (worker up/down, model version, notification mode,
  dryRun, historyId, last processed) + recent-activity table; 401 → injectable
  `onUnauthorized` (defaults to redirect `/auth/login`).
- `web/src/App.tsx` — QueryClientProvider + header shell + Dashboard.
- Tests: `Dashboard.test.tsx` (4: loading/data/error/401), `App.test.tsx` (1).
  **Verified:** `make verify` green, 158 TS; `npm run build:web` emits JS+CSS.

### T7 — main.ts wiring + worker image build
- `src/main.ts` — when `loadUiConfig` returns non-null: build `ActivityBuffer`,
  record each classification in the pipeline callback (from `ApplyResult`,
  runPipeline unchanged), `registerAuth` + `registerHealthRoutes` + `mountUi`
  on the worker's Fastify app. `resolveUiDistDir()` → `../web/dist` (override
  `GST_UI_DIST_DIR`). All gated on the UI being enabled.
- `Dockerfile.worker` — build stage runs `npm run build:web`; runtime copies
  `web/dist` (static only, not the toolchain).
- `docs/deploy-suga-gcp.md` §5a + `config/config.example.yml` — `GST_UI_*` env,
  Google Web-client prerequisite, HTTPS-ingress redirect URI.
- **Verified:** `make verify` green with UI env unset (backward compat, existing
  suite unchanged); `build:prod` emits `dist/main.js`. Image build deferred (no
  Docker daemon); end-to-end browser sign-in pending the operator's Google client.

## Phase 2 — Deadletter + on-demand ops (complete)

Plan: [`PLAN-phase2.md`](./PLAN-phase2.md). `make verify` green: 188 TS / 103 Python.

| # | Task | Status |
|---|------|--------|
| T1 | DeadletterStore | ✅ |
| T2 | Extract processNotification | ✅ |
| T3 | GET /api/deadletter | ✅ |
| T4 | retry + discard | ✅ |
| T5 | reclassify + watch routes | ✅ |
| T6 | Deadletter page | ✅ |
| T7 | Operations page | ✅ |
| T8 | Wiring + react-router nav | ✅ |

- `src/ui/deadletter.ts` — `DeadletterStore`: parse both writer shapes →
  normalized `{id, at, source, kind, gmailMessageId?, historyId?, error,
  retryable}`; `list()`, `remove()` (temp+rename). Tests (7).
- `src/pubsub/worker.ts` — extracted `processNotification()` (behavior-preserving;
  worker tests unchanged); retry replays the same code. Test (2).
- `src/ui/routes/deadletter.ts` — list + retry (dispatch: Gmail-id→runPipeline,
  notification→processNotification, invalid→not_retryable; succeeded removed) +
  discard. Tests (8). `src/ui/routes/ops.ts` — reclassify (per-id results) +
  watch (pubsub-only, poll→409). Tests (5).
- `web/`: `Deadletter.tsx` (list, per-row Retry disabled when not retryable,
  Discard), `Operations.tsx` (reclassify form + watch button), `App.tsx`
  react-router nav across Dashboard/Deadletter/Operations; API client extended.
  Tests: Deadletter (4), Operations (3), App nav (1). Added RTL `cleanup()` to
  `test-setup.ts` (web project has no Vitest globals → no auto-cleanup).
- `src/main.ts` — `classify` (returns ApplyResult) / `pipeline` (void) split;
  registers deadletter + ops routes with the live pipeline, processNotification
  replay, and `registerWatch` (pubsub). Dep: `react-router-dom`.
- **Deferred (unchanged from Phase 1):** worker image build (no daemon),
  end-to-end browser run (needs the Google OAuth client).

## Phase 3 — dryRun runtime toggle (complete)

Plan: [`PLAN-phase3.md`](./PLAN-phase3.md). `make verify` green: 202 TS / 103 Python.

| # | Task | Status |
|---|------|--------|
| T1 | OverridesStore + DryRunState | ✅ |
| T2 | Settings route | ✅ |
| T3 | main.ts wiring + health reflects runtime value | ✅ |
| T4 | Dashboard dryRun toggle | ✅ |

- `src/ui/overrides.ts` — `DryRunState` (get/set in-memory value the pipeline
  reads each classification); `OverridesStore` persists `{dryRun}` to
  `<state>/overrides.json` (temp+rename, mkdir; missing/corrupt/ill-typed→{}).
  Tests (6).
- `src/ui/routes/settings.ts` — `GET /api/settings` → `{dryRun}`;
  `PUT /api/settings/dry-run` (boolean body, 400 otherwise) → set+persist. Tests (5).
- `src/main.ts` — boot effective dryRun = `override ?? cfg.dryRun` (UI enabled)
  / `cfg.dryRun` (disabled, no override I/O); `classify` reads `dryRunState.get()`;
  settings route persists via OverridesStore. `/api/health` `dryRun` changed to a
  **getter** (`() => boolean`) so the dashboard reflects live toggles (health
  route + test updated).
- `web/`: Dashboard Mode card is now an interactive toggle (Dry run ⇄ Live);
  switching to Live requires `window.confirm`; PUTs and invalidates health.
  Client `setDryRun()`. Tests (3 added; Dashboard now 7).
- **Invariant held:** UI-disabled behavior byte-for-byte unchanged (dryRun ==
  cfg.dryRun, no override file). Confirmed by `make verify` green with UI unset.

## Phase 4 — Training control (complete)

Plan: [`PLAN-phase4.md`](./PLAN-phase4.md). `make verify` green: 218 TS / 105 Python.

| # | Task | Status |
|---|------|--------|
| T1 | publish.py uploads eval/latest.json | ✅ |
| T2 | RBAC manifest + deploy doc | ✅ |
| T3 | TrainerControl (k8s) | ✅ |
| T4 | Eval reader | ✅ |
| T5 | Training routes | ✅ |
| T6 | Training page | ✅ |
| T7 | Wiring + nav | ✅ |

- `training/publish.py` — also uploads `models/eval/v{N}.json` (written by
  train.py) → `gs://BUCKET/eval/latest.json` when present. Tests (8 total).
- `deploy/rbac-trainer-trigger.yaml` — Role (batch: create jobs, get/list
  jobs+cronjobs) + RoleBinding to `gst-worker`. `docs/deploy-suga-gcp.md` §6a:
  RBAC apply, `GST_TRAIN_*` env, Suga-RBAC confirm-or-fallback.
- `src/ui/training/trainerControl.ts` — `TrainerControl` over a narrow `K8sBatch`
  port (testable `mapRun`/`TrainerControlImpl`) + `createKubeBatch` adapter
  (@kubernetes/client-node, in-cluster; integration-only). Manual Job =
  `gst-trainer-manual-<ts>` from the CronJob template. Tests (3).
- `src/ui/training/eval.ts` — `readEval(bucket)` downloads+parses
  `eval/latest.json`; missing/corrupt → null. Tests (3).
- `src/ui/routes/training.ts` — `POST /api/training/run` (409 if active),
  `GET /api/training/status`, `GET /api/training/eval`. Tests (6).
- `web/`: `Training.tsx` — Retrain (confirm), runs table (polled), eval panel;
  graceful "not enabled" on 404. Nav tab added. Tests (4).
- `src/main.ts` — registers training routes only when `GST_TRAIN_CRONJOB` +
  `GST_ARTIFACTS_BUCKET` set; k8s init failure logs a warning and skips (no boot
  crash). Dep: `@kubernetes/client-node`.
- **Design note:** the Training tab always shows; the page degrades to "not
  enabled on this deployment" when the routes are absent (simpler + more robust
  than gating the nav on a health flag).
- **Deferred (operator-side):** worker image build (no daemon), and the
  end-to-end retrain (needs the cluster + the confirmed RBAC binding).

**All four phases complete.** The ops UI (opt-in via GST_UI_ENABLED) provides
monitoring, deadletter recovery, on-demand ops, a dryRun toggle, and training
control — with the worker byte-for-byte unchanged when disabled.

## Notes / decisions
- Single `package.json` for worker + web. Web build tooling is in
  `devDependencies`; the runtime image (`npm ci --omit=dev`) ships only the
  built `web/dist`, not the React/Vite toolchain.
- `@vitejs/plugin-react` pinned to **v4**: v6 requires Vite 8, which conflicts
  with vitest 3's Vite 6.

## How to resume
1. Read `SPEC.md`, `PLAN.md`, then this file.
2. `make verify` — confirm baseline green.
3. Continue at the next ⬜ task, TDD per unit. Keep the UI opt-in: the
   UI-disabled path must add zero routes / zero behavior change.
