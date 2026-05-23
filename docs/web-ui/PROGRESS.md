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
| T4 | Google sign-in + session + allowlist guard | ⬜ not started (review checkpoint) |
| T5 | `/api/health` + activity buffer | ⬜ not started |
| T6 | Dashboard page | ⬜ not started |
| T7 | main.ts wiring + worker image build | ⬜ not started |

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
