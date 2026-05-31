# Spec: Operations Web UI

> Feature spec, companion to the system-level [`/SPEC.md`](../../SPEC.md). Scope
> confirmed with the operator 2026-05-22. Status: **approved 2026-05-22; Phase 1
> planning**. Live plan + status: [`PLAN.md`](./PLAN.md).

## Objective

A browser-based operations console for gmail-smart-tagging, embedded in the
worker container, so the operator can **monitor** and **operate** the running
service without shelling into the pod or running CLIs.

**User:** a single operator (the watched-account owner, `mark@digitalgeneralists.com`).
Not multi-tenant.

**Why:** today the only runtime surface is `GET /healthz` + CLIs (`reclassify`,
`watch`) + a Python training CronJob. Operating the system means kubectl/exec.
A small web console makes the common actions — see health, drain the deadletter
queue, reclassify a message, refresh the Gmail watch, flip dryRun, kick off a
retrain — point-and-click.

**Success looks like:** signing in with Google, landing on a live dashboard, and
performing every in-scope operation from the browser, with the worker behaving
identically to today when the UI is disabled.

### Scope (confirmed with operator)
1. **Monitoring dashboard** — worker up/down, model version, notification mode,
   `dryRun` state, last historyId + cursor lag, recent classification activity.
   > Recent activity is now served by the durable assessment store
   > (`/api/assessments`), not the in-memory buffer — it survives restarts. The
   > full searchable history + Gmail picker live on the **Reviewed Mail** tab.
   > See [`docs/assessment-history/SPEC.md`](../assessment-history/SPEC.md).
2. **Deadletter inspect + retry** — list failed messages with their error, retry
   or discard individually/in bulk.
3. **On-demand ops** — reclassify by message ID(s); (re)register the Gmail watch
   (shown only in Pub/Sub mode — hidden in poll mode, where there is no watch);
   toggle `dryRun` at runtime.
4. **Training control** — trigger a retrain (k8s Job from the `gst-trainer`
   CronJob), see recent training-run status, view the latest eval metrics.

### Non-goals
- Multi-user accounts, roles, or audit beyond structured logs.
- Editing model/config content in the browser (config stays in GCS; the model is
  produced by training). The UI *operates*; it does not author artifacts.
- Mobile-first design. A desktop ops console is fine.

## Tech Stack

- **Backend:** existing TypeScript worker (Node 22, Fastify, ESM). New route
  modules under `src/ui/`. New deps (this spec's approval is the go-ahead):
  - `@fastify/static` — serve the built SPA.
  - `@fastify/cookie` + `@fastify/oauth2` (or `openid-client`) — Google sign-in +
    signed session cookie.
  - `@fastify/rate-limit` — throttle auth + mutation endpoints (public ingress).
  - `@kubernetes/client-node` — create training Jobs from the CronJob (Phase 4).
- **Frontend:** React 18 + Vite + TypeScript SPA in `web/`. Server state via
  React Query (polling); no heavy global store. Minimal styling, production-
  quality (see `frontend-ui-engineering`), not AI-generated-looking.
- **Build:** Vite builds `web/` → `web/dist/`; the worker serves it. Worker build
  stays `tsc` (`tsconfig.build.json`).

## Commands

```
Install:        npm install            # web deps added to the single package.json
Dev (worker):   npm run dev            # tsx watch src/main.ts (existing)
Dev (web):      npm run dev:web        # vite dev server, proxies /api → worker
Build (web):    npm run build:web      # vite build → web/dist
Build (prod):   npm run build:prod     # tsc worker; build:web runs alongside in Docker
Test:           npm test               # vitest: backend + web component tests
Lint/Types:     npm run lint / npm run typecheck
Full gate:      make verify
```

The worker mounts the UI only when configured (Boundaries → opt-in). With UI env
unset, `npm run dev` / the image behave exactly as today.

## Project Structure

```
src/ui/
  app.ts            → mounts UI onto the existing Fastify app (static + /api)
  auth.ts           → Google OAuth flow, session cookie, email-allowlist guard
  routes/
    health.ts       → GET /api/health (extends HealthSnapshot)
    deadletter.ts   → GET list, POST /retry, POST /discard
    ops.ts          → POST /reclassify, POST /watch, GET/PUT /settings/dry-run
    train.ts        → POST /train, GET /train/status, GET /train/eval   (Phase 4)
  activity.ts       → REMOVED — superseded by the durable assessment store
                      (assessments/store.ts); see docs/assessment-history/
  overrides.ts      → runtime dryRun override, persisted to <state>/overrides.json
src/server.ts       → unchanged /healthz; UI mounted separately from main.ts

web/
  index.html
  vite.config.ts
  src/
    main.tsx, App.tsx
    pages/         → Dashboard, Deadletter, Operations, Training
    components/    → shared UI
    api/           → typed fetch client for /api
web/dist/          → build output (gitignored; produced in the worker image)

tests/ui/          → backend route + auth + overrides tests (vitest)
web/src/**/*.test.tsx → component tests (vitest + @testing-library/react)
```

## Code Style

Backend routes follow the existing dependency-injection + narrow-interface style
(`src/server.ts`, `src/model/gcsSync.ts`): handlers take injected deps so they
test without a live Fastify server or real GCS/k8s.

```ts
// src/ui/routes/deadletter.ts
export interface DeadletterDeps {
  readonly store: DeadletterStore;                       // read/rewrite the jsonl file
  readonly retry: (messageId: string) => Promise<void>;  // reuse the pipeline
}

export function registerDeadletterRoutes(app: FastifyInstance, deps: DeadletterDeps): void {
  app.get("/api/deadletter", async () => ({ entries: await deps.store.list() }));

  app.post<{ Body: { ids: string[] } }>("/api/deadletter/retry", async (req) => {
    const results = await Promise.allSettled(req.body.ids.map(deps.retry));
    return summarize(req.body.ids, results); // removes succeeded ids from the file
  });
}
```

Frontend: function components + hooks, React Query for server state, a typed API
client (no `any` across the network boundary). Each page polls its `/api`
endpoint; mutations invalidate the query.

## Testing Strategy

- **Framework:** vitest (already in use) both sides; `@testing-library/react` for
  components.
- **Backend (`tests/ui/`):** unit-test each route handler with injected fakes —
  auth guard (allowed vs rejected email, missing/expired session), deadletter
  list/retry/discard with a fake store, dryRun override read/persist, reclassify
  + watch delegating to existing functions, train route with a fake k8s client.
  No network, no real Google/GCS/k8s.
- **Frontend:** component tests per page covering loading/empty/error/data states
  and that actions hit the right endpoint.
- **Backward-compat gate:** `make verify` green with all UI env unset; the
  existing 122 TS / 103 Python tests keep passing unchanged.
- **Manual/e2e:** sign-in + each operation verified in a browser against a local
  worker before the cloud smoke test (`browser-testing-with-devtools`).
  Playwright e2e is a possible later addition, out of scope for v1.

## Boundaries

- **Always:**
  - Keep the UI opt-in: mounted only when `GST_UI_ENABLED=true` (and OAuth env
    present); unset = today's behavior, no new routes, no auth surface.
  - Guard every `/api` route with the auth middleware; reject any email not on
    the allowlist (default `[cfg.gmail.account]`, override `GST_UI_ALLOWED_EMAILS`).
  - Reuse existing logic (`registerWatch`, the reclassify path, the pipeline)
    rather than reimplementing it behind the API.
  - TDD per unit, injected deps, `make verify` before each commit.
- **Ask first:**
  - The k8s RBAC + GSA changes for the training trigger (Phase 4).
  - Extending `publish.py` to upload eval metrics to GCS.
  - Any change to how `dryRun` flows through the pipeline.
- **Never:**
  - Expose `/api` without auth, or log session tokens / OAuth secrets.
  - Let the UI write config or model artifacts.
  - Change default (UI-disabled) runtime behavior.
  - Commit the web OAuth client secret or session secret.

## Phasing

Large feature; ship in reviewable slices, each independently mergeable and green.

| Phase | Delivers | Key risk |
|-------|----------|----------|
| 1 | Vite scaffold + worker serves SPA; Google sign-in + session + allowlist; **monitoring dashboard** (extended `/api/health` + activity buffer). | OAuth flow, image-build wiring. |
| 2 | **Deadletter** inspect/retry/discard; **reclassify** + **watch** ops. | Safe rewrite of `deadletter.jsonl`; reusing the pipeline. |
| 3 | **dryRun runtime override** (persisted; pipeline reads override). | Changing dryRun flow without breaking config semantics. |
| 4 | **Training control**: trigger Job from CronJob, run status, eval view. | k8s API access + RBAC + GSA perms; publishing eval to GCS. |

## Success Criteria

- An allowlisted Google account signs in and reaches the dashboard; a
  non-allowlisted account is rejected; no `/api` route responds without a valid
  session.
- Dashboard shows live worker health, model version, notification mode, dryRun
  state, cursor lag, and recent activity, refreshing without a full reload.
- A deadletter entry can be retried (succeeds → removed) or discarded from the
  browser.
- Reclassify a message by ID and (re)register the watch from the browser; both
  reflect in the worker logs / dashboard.
- Toggling dryRun in the UI changes pipeline behavior at runtime and survives a
  worker restart.
- "Retrain now" creates a training Job; its status and the resulting eval metrics
  are visible; the worker hot-reloads the new model.
- `make verify` green with UI env unset; existing tests unchanged.

## Resolved Decisions

1. **Ingress exposure → public ingress.** The UI gets a persistent
   `https://host`. Implications, folded into the build:
   - Fixed OAuth redirect URI (e.g. `https://host/auth/callback`) registered in
     the Google console; the host comes from `GST_UI_PUBLIC_URL`.
   - Session cookie is `Secure` + `HttpOnly` + `SameSite=Lax`.
   - Rate-limit the auth + mutation endpoints (`@fastify/rate-limit`).
   - Health/readiness still on the unauthenticated `/healthz`; the UI and `/api`
     are separate and fully guarded.
2. **Training trigger (Phase 4) → plan for k8s RBAC.** The worker creates a Job
   from the `gst-trainer` CronJob via the k8s API (`@kubernetes/client-node`,
   in-cluster config). Needs a Role/RoleBinding granting the `gst-worker` KSA
   `create` on `jobs` and `get/list` on `cronjobs`, shipped as a manifest in
   `deploy/`. **Confirm Suga allows this binding before Phase 4 ships**; the
   "trainer-polls-a-flag" fallback stays documented as a contingency.

## Open Questions (deferred to their phase)

- **Eval surfacing (Phase 4):** extend `publish.py` to also upload
  `eval/v{N}.json` → `gs://BUCKET/eval/latest.json` so the UI can read metrics.
  (Default: yes; revisit at Phase 4.)
- **Session store:** signed stateless cookie (default, fine for one user) vs.
  server-side session on `/app/data`.
- **dryRun override persistence path:** `<cfg.paths.state>/overrides.json`
  alongside `history.json` (default).
