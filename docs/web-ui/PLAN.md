# Operations Web UI — Phase 1 plan (Auth + Dashboard)

> Plan for **Phase 1** of [`SPEC.md`](./SPEC.md). Status: **awaiting review**.
> Live task status: [`PROGRESS.md`](./PROGRESS.md) (created once building starts).
> Phases 2–4 are scoped in the spec; they get their own plan when reached.

## Phase 1 goal

Sign in with Google and land on a live monitoring dashboard, served by the
worker container. Every `/api` route is auth-guarded. With the UI env unset the
worker behaves **exactly** as today (no routes, no auth surface, `make verify`
unchanged).

Out of Phase 1 (later phases): deadletter, reclassify/watch ops, dryRun toggle,
training control. Phase 1's dashboard reports `cfg.dryRun` read-only.

## Operator prerequisite (not code)

Create a **Google OAuth 2.0 Web client** in the GCP console (separate from the
offline Gmail token): authorized redirect URI `https://HOST/auth/callback` (and
`http://localhost:8080/auth/callback` for local dev). Client id/secret are
supplied to the worker via env. Documented in the Phase 1 deploy notes (T7).

## Dependency graph

```
T1 scaffold ──┬────────────────────────────► T6 dashboard page
              │                                   ▲
T2 static serving ◄── T1                          │
              ▲                                    │
T3 ui-config ─┴─► T4 auth (OAuth+session+guard) ──► T5 /api/health + activity
                                                   │
              all ─────────────────────────────► T7 main.ts wiring + image build
```

`runPipeline` is **not** changed: the activity buffer records in `main.ts`'s
pipeline callback (`src/main.ts:111`) from the returned `ApplyResult`.

## Tasks

Vertical where possible; T1 is unavoidable scaffolding. Each task is independently
mergeable and leaves `make verify` green. TDD per unit (test → red → green).

### T1 — Frontend scaffold + build wiring
- **Do:** `web/` Vite + React 18 + TS project (`index.html`, `vite.config.ts`,
  `src/main.tsx`, `src/App.tsx` placeholder). `npm` scripts `dev:web` (vite,
  proxy `/api` → `http://localhost:8080`) and `build:web` (→ `web/dist`).
  Add `web/dist` to `.gitignore`. Add `@testing-library/react` + jsdom to vitest.
- **Acceptance:** `npm run build:web` emits `web/dist/index.html`; `npm run dev:web`
  serves the placeholder; `npm test` still green; root `tsc`/eslint cover `web/`
  without errors.
- **Verify:** `npm run build:web && ls web/dist/index.html`; `make verify`.

### T2 — Worker serves the SPA (opt-in)
- **Do:** `src/ui/app.ts` `mountUi(app, opts)` registering `@fastify/static` on the
  **existing** Fastify instance: serve `web/dist` at `/`, SPA fallback to
  `index.html` for non-`/api` non-`/healthz` paths. Mounted only when enabled.
- **Acceptance:** with `web/dist` present + UI enabled, `GET /` returns the SPA;
  `GET /healthz` unchanged; with UI disabled, no `/` route exists.
- **Verify:** unit test `mountUi` against a temp dir (200 + index.html when on;
  route absent when off). `make verify`.

### T3 — UI config + env parsing
- **Do:** `src/ui/config.ts` — parse/validate `GST_UI_ENABLED`,
  `GST_UI_OAUTH_CLIENT_ID/SECRET`, `GST_UI_SESSION_SECRET`, `GST_UI_PUBLIC_URL`,
  `GST_UI_ALLOWED_EMAILS` (CSV; default `[cfg.gmail.account]`) → a `UiConfig`
  (zod). Disabled → `null`. Enabled with missing required env → clear error.
- **Acceptance:** valid env → typed config; allowlist defaults to the watched
  account; enabled-but-incomplete env throws a precise message; disabled → null.
- **Verify:** unit tests for each branch. Pure, no network. `make verify`.

### T4 — Google sign-in + session + allowlist guard
- **Do:** `src/ui/auth.ts` — `GET /auth/login` (redirect to Google),
  `GET /auth/callback` (exchange code, fetch userinfo, check email ∈ allowlist →
  set signed `Secure HttpOnly SameSite=Lax` session cookie), `POST /auth/logout`.
  `requireSession` guard for `/api/*`: 401 (or login redirect) when no/expired
  session, 403 when email not allowlisted. Token-exchange + userinfo injected as
  deps so tests use fakes. `@fastify/cookie` (+ `@fastify/oauth2` or
  `openid-client`); `@fastify/rate-limit` on `/auth/*`.
- **Acceptance:** allowed email → valid session cookie + redirect to `/`; rejected
  email → 403; missing/tampered/expired cookie on `/api/*` → 401; secrets never
  logged.
- **Verify:** unit tests with fake token-exchange/userinfo for allow/reject/expiry.
  `make verify`.

### T5 — `/api/health` + activity buffer
- **Do:** `src/ui/activity.ts` — bounded in-memory ring buffer
  (`record(entry)` / `recent(n)`, default cap ~200). `src/ui/routes/health.ts` —
  `GET /api/health` returns the existing `HealthSnapshot` plus `notificationKind`,
  `dryRun` (from `cfg.dryRun`), and `recentActivity`. Guarded by `requireSession`.
- **Acceptance:** authed `GET /api/health` returns merged JSON; unauthed → 401;
  buffer evicts oldest past cap; entries carry messageId, labels applied, model
  version, timestamp.
- **Verify:** unit tests for buffer eviction + the route with a fake health
  provider + a seeded buffer. `make verify`.

### T6 — Dashboard page
- **Do:** `web/src/pages/Dashboard.tsx` + typed `web/src/api/` client; React Query
  polling `/api/health` (~5s); render worker up/down, model version, notification
  mode, dryRun, last historyId + cursor lag, recent activity table; on 401 redirect
  to `/auth/login`. Minimal production-quality styling.
- **Acceptance:** renders loading / error / data states; a 401 triggers the login
  redirect; polling updates without a full reload.
- **Verify:** component tests (RTL) for the three states + the 401→login path;
  manual browser check against a local worker (`browser-testing-with-devtools`).

### T7 — main.ts wiring + worker image build
- **Do:** in `main.ts`, when UI enabled: build `UiConfig` (T3), `mountUi` (T2),
  register auth (T4) + health route (T5), and record activity from the pipeline
  callback. Add a Vite build stage to `Dockerfile.worker` so the runtime image
  ships `web/dist`; `build:prod` docs note the web build. Phase 1 deploy notes:
  the new `GST_UI_*` env, the Google web-client prerequisite, and the public
  ingress + redirect URI.
- **Acceptance:** `make verify` green with UI env **unset** (backward compat,
  existing 122 TS / 103 Python unchanged); with env set, a local worker serves the
  dashboard end-to-end (sign in → live data); worker image builds with `web/dist`.
- **Verify:** `make verify`; local end-to-end browser run; `make docker-build-worker`
  (deferred if no Docker daemon — note it in PROGRESS).

## Checkpoints

- **After T2:** static serving works and is opt-in — confirm `/healthz` and the
  UI-disabled default are untouched before adding auth.
- **After T4:** auth reviewed (allow/reject/expiry, cookie flags, no secret
  logging) before any data endpoint goes behind it.
- **After T7 (Phase 1 done):** demo — sign in, see the live dashboard. Review,
  then plan **Phase 2** (deadletter + ops). Decide commit/PR strategy for Phase 1.

## New dependencies (Phase 1)

Runtime: `@fastify/static`, `@fastify/cookie`, `@fastify/rate-limit`,
`@fastify/oauth2` (or `openid-client`), `react`, `react-dom`,
`@tanstack/react-query`. Dev: `vite`, `@vitejs/plugin-react`,
`@testing-library/react`, `jsdom`, `@types/react`, `@types/react-dom`.
(Approved in principle via the spec; listed here for the install step in T1/T4.)

## Risks / watch-items

- **Single `package.json`** for worker + web: keep web-only deps from bloating the
  runtime `npm ci --omit=dev` layer — web build deps are `devDependencies`; only
  `web/dist` (static files) ships in the runtime image, not the React toolchain.
- **OAuth correctness** is the main Phase 1 risk; injected token-exchange/userinfo
  keep it unit-testable, but the real flow needs the manual browser checkpoint.
- **Backward compat** is the hard invariant: the UI-disabled path must add zero
  routes and zero behavior change. Asserted in T2 and re-checked in T7.
