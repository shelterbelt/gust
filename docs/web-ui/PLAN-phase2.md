# Operations Web UI — Phase 2 plan (Deadletter + On-demand ops)

> Plan for **Phase 2** of [`SPEC.md`](./SPEC.md). Status: **awaiting review**.
> Phase 1 (auth + dashboard) shipped in `f9eaf20` + `2f38162`. Status tracker:
> [`PROGRESS.md`](./PROGRESS.md).

## Phase 2 goal

From the browser: inspect the deadletter queue and retry/discard entries;
reclassify messages by id; (re)register the Gmail watch. All behind the
existing session guard. UI stays opt-in; the worker is unchanged when disabled.

Out of scope (later): dryRun runtime toggle (Phase 3), training control (Phase 4).

## The central design decision — retry semantics

Deadletter entries are **not uniform** (see `src/pubsub/worker.ts:137`,
`src/poll/poller.ts:132`):

| Source | `kind` | `msgId` is… | Payload | Retryable how |
|--------|--------|-------------|---------|---------------|
| Poller | `permanent` | a **Gmail message id** | none | `runPipeline(msgId)` directly |
| Pub/Sub | `permanent` | a **Pub/Sub message id** | base64 notification (has `historyId`) | re-process the notification: list messages since `historyId` → pipeline each |
| Pub/Sub | `invalid_payload` | Pub/Sub message id | base64 garbage | **not retryable** — discard only |

So retry needs a small strategy, not one code path. **Proposed approach:**
- Extract the worker's notification-processing body (`worker.ts:103–115`) into a
  reusable `processNotification(payload, deps)` so both the live worker and the
  retry path replay it identically — no logic fork.
- Retry dispatches on the entry: Gmail-id entry → `runPipeline`; notification
  entry → `processNotification`; `invalid_payload` → 422 "not retryable" (the UI
  offers only Discard for those).
- On success, the entry is removed from `deadletter.jsonl`; on failure it stays,
  with the error surfaced.

This refactor (T2) is the riskiest piece; it's behavior-preserving and covered
by the existing worker tests plus new ones.

## Dependency graph

```
T1 DeadletterStore ─┬─► T3 GET /api/deadletter ─► T6 Deadletter page ─┐
                    └─► T4 retry/discard ────────┘                    ├─► T8 wiring + nav
T2 processNotification refactor ─► T4                                  │
T5 POST /api/reclassify ───────────────► T7 Operations page ──────────┤
T5b POST /api/watch ───────────────────►            ─────────────────┘
```

## Tasks

TDD per unit; each leaves `make verify` green and is independently mergeable.

### T1 — DeadletterStore
- `src/ui/deadletter.ts`: read `deadletter.jsonl`, parse each line tolerant of
  both shapes, normalize to `{ id, at, source, kind, gmailMessageId?, historyId?,
  error, retryable }`. `id` = stable hash of the raw line (so retry/discard
  target a specific entry). `list()`, `remove(ids)` via temp-file write + rename
  (atomic; single replica). Missing file → empty list.
- **Verify:** unit tests — mixed-shape fixture parses; `remove` rewrites
  correctly; corrupt line is skipped, not fatal; missing file → `[]`.

### T2 — Extract `processNotification`
- Pull `worker.ts` notification handling into `processNotification(payload,
  { gmail, state, pipeline, watchedAccount, logger, now })`; `Worker.handle`
  calls it. Pure refactor.
- **Verify:** existing worker tests stay green unchanged; add a direct test for
  the extracted function.

### T3 — GET /api/deadletter
- `src/ui/routes/deadletter.ts` `registerDeadletterRoutes`; guarded list endpoint
  returning normalized entries (no raw payloads).
- **Verify:** route test — authed returns entries, unauthed 401.

### T4 — POST /api/deadletter/retry + /discard
- Retry: dispatch per the strategy above; remove succeeded ids; report
  per-id outcome. Discard: remove ids unconditionally. Both guarded.
- Deps injected: `retryGmailMessage`, `retryNotification`, `store`.
- **Verify:** retry of a Gmail-id entry calls runPipeline + removes it; retry of
  a notification entry replays + removes; `invalid_payload` → 422, kept; discard
  removes; all guarded.

### T5 — POST /api/reclassify + POST /api/watch
- `/api/reclassify` `{ messageIds: string[] }` → `runPipeline` each, return
  per-id `ApplyResult` summary. `/api/watch` → reuse `registerWatch`
  (`src/cli/watch.ts`); pubsub-only → 409 + clear message in poll mode.
- **Verify:** reclassify delegates to the pipeline (fake gmail/model); watch
  returns historyId/expiration; poll-mode watch → 409. Guarded.

### T6 — Deadletter page (web)
- `web/src/pages/Deadletter.tsx` — table of entries (time, source, kind, error,
  retryable), per-row Retry (disabled when not retryable) + Discard, bulk select;
  React Query list + mutations that invalidate on success.
- **Verify:** RTL — renders list/empty/error; retry+discard call the right
  endpoints; non-retryable row's Retry is disabled.

### T7 — Operations page (web)
- `web/src/pages/Operations.tsx` — reclassify form (message ids) showing
  per-id results; "Register watch" card showing the new expiry, gated on the
  live notification mode (`/api/health`) so it renders only in Pub/Sub mode and
  is hidden in poll mode.
- **Verify:** RTL — submit posts ids + renders results; watch button posts +
  renders expiry (pubsub); watch card hidden in poll mode.

### T8 — Wiring + navigation
- Register the new routes in `main.ts` (deps: deadletter path/store, runPipeline
  closure, gmail, `registerWatch`, notification kind). Add client-side nav across
  Dashboard / Deadletter / Operations.
- **Decision needed:** `react-router-dom` (clean deep links; the SPA fallback
  already supports them) **vs** a minimal hash/tab nav (no new dep). Recommend
  `react-router-dom`.
- **Verify:** `make verify` green with UI disabled (backward compat); local
  end-to-end: list a seeded deadletter entry, retry it, reclassify an id.

## Checkpoints
- **After T2:** confirm the worker refactor is behavior-preserving (worker tests
  unchanged) before building retry on top.
- **After T4:** review retry semantics (the three entry types handled correctly)
  before the UI exposes the buttons.
- **After T8 (Phase 2 done):** demo; decide commit; plan Phase 3 (dryRun toggle).

## New dependencies
Likely just `react-router-dom` (pending the T8 decision). No new backend deps.

## Risks
- **Retry of Pub/Sub notification entries** is the main risk — mitigated by the
  T2 refactor so retry replays the *same* code the worker runs.
- **File rewrite races:** single replica + temp-file-rename keeps it safe; the
  worker only appends, the UI only rewrites — no concurrent writer to the same
  region in practice, but document the assumption.
