# Implementation Plan: Assessment History & Message Picker

Companion to [`docs/assessment-history/SPEC.md`](../docs/assessment-history/SPEC.md).
Status: **draft — awaiting review**. Prepared 2026-05-25.

## Overview

Replace the ephemeral in-memory `ActivityBuffer` with a durable SQLite store on
the existing `/app/data` state volume that records an enriched record for every
classification (poll, Pub/Sub, on-demand reclassify). Surface that history in a
new **Reviewed Mail** console tab with search/filter, a per-message detail view
showing per-label scores against their thresholds, and a search-backed picker
that can find any Gmail message and assess it on demand. Fix the original
complaint as a side effect: the Dashboard's "Recent activity" reads the durable
store and survives restarts.

## Architecture Decisions

- **SQLite on the state volume**, not S3 or JSONL. The volume is already durable
  and single-writer (`deploy-suga-aws.md` §5); SQLite gives indexed
  subject/sender/label/date search without loading the whole history into memory.
  One row per assessment **event** (append-only) so re-assessments preserve
  model-version history.
- **Label names + thresholds come from the loaded `Model`**, not Gmail. `Label`
  already carries `name` and `threshold` (`src/model/types.ts`). No `listLabels`
  call; the detail view can draw the threshold line directly. *(Resolves spec open
  question #2.)*
- **`runPipeline` return is extended additively** — it returns the message summary
  and `LabelPrediction[]` alongside the existing `ApplyResult`. The `reclassify`
  CLI and existing tests ignore the new fields; no breaking change.
- **On-demand assessment reuses `POST /api/reclassify`** — `classify()` now
  persists, so the picker's "Assess" writes a row with no new write route.
- **Capture is gated on the ops UI being enabled** (same gate as the activity
  buffer today). A headless worker writes no DB and behaves exactly as before.
- **`recentActivity` is removed from `/api/health`** and the Dashboard reads
  `/api/assessments?limit=50` instead — one durable source of truth.
  *(Resolves spec open question #1.)*

## Dependency Graph

```
T0 better-sqlite3 dep + Docker verify
        │
T1 schema + AssessmentStore (+ prune)        ← foundation
        │
T2 enriched runPipeline + label/threshold resolver + classify() persists + wire store
        │   (data now flows durably)
        ├────────────────────────────────────────────┐
T3 GET /api/assessments (list/filter/paging) + client │
        │                                              │
        ├── T4 Reviewed Mail: History view + nav       │
        ├── T5 Dashboard recent activity → /api/assessments
        │
T6 GET /api/assessments/:messageId + detail drawer (score bars + threshold)
        │
T7 gmail.searchMessages + GET /api/messages/search + client
        │
T8 Reviewed Mail: Find-in-Gmail view + Assess (reuse reclassify)
        │
T9 retention wiring (env + boot prune + daily timer)
        │
T10 remove ActivityBuffer + drop recentActivity from health + docs
```

Implementation is bottom-up; each task after T2 is a vertical slice that leaves
the app working.

---

## Task List

### Phase 0 — De-risk

## Task 0: Add `better-sqlite3` and verify it builds in the worker image

**Description:** Add the native SQLite dependency and prove its prebuilt binary
resolves in the linux/amd64 worker image before any code depends on it. Fail fast
if the prebuild is missing (would force adding build toolchain to the Dockerfile).

**Acceptance criteria:**
- [ ] `better-sqlite3` (+ `@types/better-sqlite3`) added to `package.json`.
- [ ] A throwaway `new Database(":memory:")` open+query runs under `npm test` locally.
- [ ] The worker Docker image builds and a container can open an on-disk DB
      (verified via a one-off `node -e` in the built image).

**Verification:**
- [ ] `npm install` clean; `npm test` still green.
- [ ] `make docker-build-worker` (or the documented build) succeeds; manual
      in-container open of `/tmp/x.db` works.

**Dependencies:** None
**Files likely touched:** `package.json`, `package-lock.json`, possibly `Dockerfile`/`Makefile`.
**Estimated scope:** Small (de-risk spike)

---

### Phase 1 — Foundation: durable store + capture

## Task 1: Assessment schema + `AssessmentStore`

**Description:** Create the SQLite schema/migration and a synchronous
`AssessmentStore` wrapping `better-sqlite3` with prepared statements: `insert`,
`query` (filters + cursor pagination), `historyForMessage`, and `prune`.

**Acceptance criteria:**
- [ ] `schema.ts` creates the `assessments` table + indices and tracks
      `PRAGMA user_version` (idempotent `CREATE ... IF NOT EXISTS`).
- [ ] `query` supports `limit`, `before` cursor, `q` (subject/sender substring,
      case-insensitive), `label`, `source`, `dryRun`; filters AND together;
      most-recent-first; returns `nextCursor`.
- [ ] `historyForMessage(messageId)` returns all events newest-first with full
      `scores`.
- [ ] `prune(olderThanIso)` deletes only expired rows and returns the count.
- [ ] JSON columns (`proposed`/`applied`/`alreadyPresent`/`scores`) round-trip.

**Verification:**
- [ ] `npx vitest run tests/ui/assessmentStore.test.ts` green (against `:memory:`).
- [ ] `npm run typecheck` clean.

**Dependencies:** T0
**Files likely touched:** `src/ui/assessments/schema.ts`, `src/ui/assessments/store.ts`, `tests/ui/assessmentStore.test.ts`.
**Estimated scope:** Medium

## Task 2: Enriched capture — pipeline return, resolver, and `classify()` persists

**Description:** Extend `runPipeline` to additively return the message summary
(subject/sender/senderName/snippet/internalDate/threadId via `getHeader`/
`extractSender`) and `LabelPrediction[]`. Add a resolver mapping `labelId →
{name, threshold}` from the loaded `Model`. In `main.ts`, build the store (only
when the UI is enabled) and have `classify()` assemble + insert one enriched row
per classification, tagging `source` (`poll`/`pubsub`/`reclassify`). Store write
is best-effort (log + continue on failure).

**Acceptance criteria:**
- [ ] `runPipeline` returns `{ ...ApplyResult, message, predictions }`; existing
      callers (CLI, tests) compile unchanged.
- [ ] `scores` includes **every** scored label with resolved `labelName` and the
      model's per-label `applied` flag.
- [ ] `classify()` inserts a row for poll/pubsub/reclassify paths; a thrown store
      error is logged and does not fail the classification.
- [ ] Store is absent (no DB writes) when `GST_UI_ENABLED` is unset.

**Verification:**
- [ ] `npx vitest run tests/pipeline tests/ui/assessmentStore.test.ts` green.
- [ ] Manual: run `npm run reclassify -- <id>` (UI enabled) → a row appears in
      `<state>/assessments.db` with subject/sender/scores populated.

**Dependencies:** T1
**Files likely touched:** `src/pipeline/run.ts`, `src/model/labelNames.ts`, `src/main.ts`, `tests/pipeline/*`.
**Estimated scope:** Medium

### Checkpoint A — Foundation
- [ ] All tests pass; `npm run build` + `build:web` clean.
- [ ] Assessments are written durably on poll/pubsub/reclassify; survive a restart.
- [ ] **Review with human before building UI surfaces.**

---

### Phase 2 — Browse history + fix the Dashboard (first user-visible slice)

## Task 3: `GET /api/assessments` + typed client

**Description:** Add the guarded list route (filters + cursor pagination) backed
by `AssessmentStore.query`, and mirror `AssessmentSummary` + `fetchAssessments`
in the web API client.

**Acceptance criteria:**
- [ ] Route parses `limit/before/q/label/source/dryRun`, clamps `limit`, returns
      `{ entries, nextCursor }`; session-guarded.
- [ ] Client `fetchAssessments(params)` typed and handles 401 like its siblings.

**Verification:**
- [ ] `npx vitest run tests/ui/assessmentRoutes.test.ts` green (fake store).
- [ ] `npm run typecheck` clean.

**Dependencies:** T2
**Files likely touched:** `src/ui/routes/assessments.ts`, `src/main.ts` (wire route), `web/src/api/client.ts`, `tests/ui/assessmentRoutes.test.ts`.
**Estimated scope:** Small–Medium

## Task 4: Reviewed Mail tab — History view

**Description:** New `ReviewedMail` page with the History sub-view: search box
(subject/sender), filter chips (label/source/dry-run), date range, results table
(Date · Sender · Subject · Proposed · Applied · dry-run badge · model version),
and cursor-based infinite scroll. Add the nav entry + route.

**Acceptance criteria:**
- [ ] Renders rows from `/api/assessments`; empty + error + loading states.
- [ ] Search and filters re-query; "load more" follows `nextCursor`.
- [ ] Nav shows "Reviewed Mail"; route renders the page.

**Verification:**
- [ ] `npx vitest run web/src/pages/ReviewedMail.test.tsx` green (RTL + `mockFetch`).
- [ ] `npx vitest run web/src/App.test.tsx` green (nav updated).

**Dependencies:** T3
**Files likely touched:** `web/src/pages/ReviewedMail.tsx`, `.css`, `.test.tsx`, `web/src/App.tsx`, `web/src/App.test.tsx`.
**Estimated scope:** Medium

## Task 5: Dashboard recent activity → durable store

**Description:** Repoint the Dashboard's "Recent activity" panel to
`/api/assessments?limit=50` so it survives restarts. (Health-side cleanup happens
in T10.)

**Acceptance criteria:**
- [ ] Recent activity renders from `/api/assessments`; survives a simulated restart
      (data persists) in manual check.
- [ ] Dashboard tests updated to the new data source.

**Verification:**
- [ ] `npx vitest run web/src/pages/Dashboard.test.tsx` green.

**Dependencies:** T3
**Files likely touched:** `web/src/pages/Dashboard.tsx`, `Dashboard.test.tsx`.
**Estimated scope:** Small

### Checkpoint B — Browse + Dashboard fix
- [ ] Operator can search/browse stored assessments; Dashboard recent activity is
      durable across restarts (original complaint fixed).
- [ ] All tests pass; builds clean. **Review with human.**

---

### Phase 3 — Detail view

## Task 6: `GET /api/assessments/:messageId` + detail drawer

**Description:** Add the per-message history route and a detail drawer opened from
a History row: per-label **score bars with the threshold line marked**,
proposed/applied/already-present, source + model version, "Open in Gmail", and a
**Re-assess** button (calls `/api/reclassify`, then refetches).

**Acceptance criteria:**
- [ ] Route returns `{ events }` newest-first incl. full `scores`; guarded.
- [ ] Drawer renders score bars + threshold; lists multiple events for a re-assessed
      message; Re-assess triggers reclassify + refetch.

**Verification:**
- [ ] `npx vitest run tests/ui/assessmentRoutes.test.ts web/src/pages/ReviewedMail.test.tsx` green.

**Dependencies:** T4
**Files likely touched:** `src/ui/routes/assessments.ts`, `web/src/pages/ReviewedMail.tsx`, `web/src/api/client.ts`, tests.
**Estimated scope:** Medium

### Checkpoint C1 — Detail
- [ ] Operator can open any assessment and see per-label scores vs thresholds.
- [ ] Tests/builds clean.

---

### Phase 4 — Search-backed Gmail picker

## Task 7: `gmail.searchMessages` + `GET /api/messages/search`

**Description:** Add `searchMessages(query, max)` to `GmailClient` (wrapping
`users.messages.list`) and the `GmailService` interface. Add a guarded route that
runs the search, fetches `format='metadata'` for each ref (bounded fan-out,
`max ≤ 50`) for subject/sender/date, and flags `assessed` by checking the store.

**Acceptance criteria:**
- [ ] `searchMessages` passes `q`, honors `maxResults`, maps refs (fake-service test).
- [ ] Route returns `PickerResult[]` with `assessed` set; clamps `max`; guarded.

**Verification:**
- [ ] `npx vitest run tests/gmail/searchMessages.test.ts tests/ui/messagesRoutes.test.ts` green.

**Dependencies:** T2 (store, for `assessed`)
**Files likely touched:** `src/gmail/client.ts`, `src/gmail/types.ts`, `src/ui/routes/messages.ts`, `src/main.ts`, tests.
**Estimated scope:** Medium

## Task 8: Reviewed Mail — Find-in-Gmail view + Assess

**Description:** Add the "Find in Gmail" sub-view: query box → `/api/messages/search`
results (subject/sender/date + "assessed ✓" badge), with an **Assess** button per
row that calls `/api/reclassify` and opens the T6 detail drawer for the fresh
assessment.

**Acceptance criteria:**
- [ ] Renders search results; Assess triggers reclassify and shows the detail.
- [ ] "assessed" badge reflects the store; loading/empty/error states handled.

**Verification:**
- [ ] `npx vitest run web/src/pages/ReviewedMail.test.tsx` green.

**Dependencies:** T6, T7
**Files likely touched:** `web/src/pages/ReviewedMail.tsx`, `.css`, `.test.tsx`, `web/src/api/client.ts`.
**Estimated scope:** Medium

### Checkpoint C2 — Picker
- [ ] Operator can search Gmail, assess any message on demand, and see it persisted.
- [ ] Full end-to-end flow works; tests/builds clean. **Review with human.**

---

### Phase 5 — Retention + cleanup

## Task 9: Retention wiring

**Description:** Add `GST_ASSESSMENT_RETENTION_DAYS` (default 90; sentinel disables),
prune on boot, and a daily timer calling `AssessmentStore.prune`.

**Acceptance criteria:**
- [ ] Env var parsed with default + disable sentinel.
- [ ] Boot prune runs; daily timer scheduled and cleared on shutdown.

**Verification:**
- [ ] `npx vitest run tests/ui/assessmentStore.test.ts` (prune) green; manual boot
      log shows prune count.

**Dependencies:** T2
**Files likely touched:** `src/main.ts`, `src/ui/auth.ts`/config env loader, tests.
**Estimated scope:** Small

## Task 10: Remove `ActivityBuffer`, slim `/api/health`, update docs

**Description:** Delete `src/ui/activity.ts` and its wiring; remove
`recentActivity` from `/api/health` and `HealthResponse`. Update
`docs/web-ui/SPEC.md` (scope), `docs/setup.md` (console capabilities), and flip
`docs/assessment-history/SPEC.md` status to approved/built.

**Acceptance criteria:**
- [ ] No references to `ActivityBuffer`/`recentActivity` remain; health route +
      test updated; full suite green.
- [ ] Docs reflect the durable store + Reviewed Mail tab.

**Verification:**
- [ ] `npm test`, `npm run typecheck`, `npm run lint`, `npm run build:web` all clean.
- [ ] `grep -r "ActivityBuffer\|recentActivity" src web` returns nothing.

**Dependencies:** T5 (Dashboard no longer uses health activity)
**Files likely touched:** `src/ui/activity.ts` (del), `src/ui/routes/health.ts`, `web/src/api/client.ts`, `tests/ui/health.test.ts`, `tests/ui/activity.test.ts` (del), docs.
**Estimated scope:** Small–Medium

### Checkpoint D — Complete
- [ ] All acceptance criteria met; full suite + builds + lint green.
- [ ] Docs updated; spec status flipped. **Ready for review / ship.**

---

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| `better-sqlite3` prebuild missing for the worker image | High (blocks everything) | T0 spike first; fallback is JSONL-on-volume (search becomes in-memory filter) — decide before T1. |
| `runPipeline` signature change ripples to CLI/tests | Medium | Keep additive; T2 verifies CLI + pipeline tests compile unchanged. |
| Store write on the hot path adds latency / can fail | Medium | Synchronous SQLite insert is sub-ms; write is best-effort (log + continue), never blocks classification. |
| Snippet/subject in the DB = mail content at rest | Low (single-tenant, private volume) | Snippet only, never full body; no more sensitive than existing logs; documented in Boundaries. |
| Gmail picker fan-out (metadata gets) hits rate/latency | Low | Bound `max ≤ 50`; cap concurrency; fetch metadata format only. |

## Open Questions

- None blocking. Spec open questions resolved by this plan: `recentActivity`
  removed from health (T10); threshold line is feasible from `Model.labels[].threshold` (T6).
- Confirm the Docker build command/target name for T0 (`make docker-build-worker`
  vs the existing `docker-push-worker`).

## Parallelization

- After **T3 defines the API contract**, T4 (History UI) and T5 (Dashboard repoint)
  can proceed in parallel.
- T7 (Gmail client + search route) can be built in parallel with T4–T6 once T2 lands;
  T8 needs both T6 and T7.
- Sequential: T0 → T1 → T2 (foundation), and T10 last (cleanup after cutover).
