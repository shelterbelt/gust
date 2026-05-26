# TODO: Assessment History & Message Picker

Tracks [`tasks/plan.md`](./plan.md). Check off as completed.

## Phase 0 — De-risk
- [x] **T0** Add `better-sqlite3@12.10.0`; verified prebuilt binary opens a DB locally (Node 25) + in the worker image (Node 22/amd64, no Dockerfile change) _(deps: none)_

## Phase 1 — Foundation: durable store + capture
- [x] **T1** Assessment schema + `AssessmentStore` (insert / query+filters+paging / historyForMessage / prune) + `:memory:` tests _(deps: T0)_
- [x] **T2** Enriched `runPipeline` return + label-name resolver from `Model` + `classify()` persists (UI-gated, best-effort, source per caller) _(deps: T1)_

### ✅ Checkpoint A — Foundation
- [x] Tests + `build`/`build:web` clean; assessments written durably (capture+store wired; on-disk reopen/restart proven by test). **Human review** — note: live-worker write path verified by unit/integration tests, not a real Gmail run (no creds in this env).

## Phase 2 — Browse history + Dashboard fix
- [x] **T3** `GET /api/assessments` (filters + cursor paging) + typed client _(deps: T2)_
- [x] **T4** Reviewed Mail tab — History view (search/filter/table + cursor "Load more") + nav _(deps: T3)_
- [x] **T4b** Label filter — `GET /api/labels` (model label set) + History dropdown _(follow-up to T4)_
- [x] **T5** Dashboard "Recent activity" → `/api/assessments?limit=50` (own query; now shows sender/subject) _(deps: T3)_

### ✅ Checkpoint B — Browse + Dashboard
- [x] Operator can search/browse history; Dashboard activity reads the durable store (survives restarts). Tests/builds clean. **Human review.**

## Phase 3 — Detail view
- [x] **T6** `GET /api/assessments/:messageId` + detail drawer (score bars + threshold line + Re-assess) _(deps: T4)_ — threshold now captured per-score at assessment time (LabelScore.threshold)

### ✅ Checkpoint C1 — Detail
- [x] Per-label scores vs thresholds visible (drawer with score bars + threshold marker + Re-assess). Tests/builds clean.

## Phase 4 — Search-backed Gmail picker
- [x] **T7** `gmail.searchMessages` + `GET /api/messages/search` (bounded metadata fetch + `assessed` flag via store.hasMessage) + tests _(deps: T2)_
- [x] **T8** Reviewed Mail — Find-in-Gmail view + Assess (reuse `/api/reclassify`) → detail drawer; History/Gmail tabbed shell _(deps: T6, T7)_

### ✅ Checkpoint C2 — Picker
- [x] Search Gmail → assess on demand → persisted → detail drawer. End-to-end works. Tests/builds clean. **Human review.**

## Phase 5 — Retention + cleanup
- [x] **T9** Retention wiring — `GST_ASSESSMENT_RETENTION_DAYS` (default 90; negative disables) + boot prune + daily timer _(deps: T2)_
- [x] **T10** Removed `ActivityBuffer` + test; dropped `recentActivity` from `/api/health` + `HealthResponse`; updated setup.md + web-ui SPEC; flipped assessment-history SPEC status _(deps: T5)_

### ✅ Checkpoint D — Complete
- [x] Full suite (264) + builds + lint green; no `ActivityBuffer`/`recentActivity` refs remain; docs updated. **Ready for review / ship** — pending a live-worker Gmail smoke on deploy.

---

### Parallelizable once unblocked
- T4 ∥ T5 (after T3 defines the contract)
- T7 ∥ T4–T6 (after T2); T8 joins T6 + T7
