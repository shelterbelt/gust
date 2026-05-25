# TODO: Assessment History & Message Picker

Tracks [`tasks/plan.md`](./plan.md). Check off as completed.

## Phase 0 — De-risk
- [x] **T0** Add `better-sqlite3@12.10.0`; verified prebuilt binary opens a DB locally (Node 25) + in the worker image (Node 22/amd64, no Dockerfile change) _(deps: none)_

## Phase 1 — Foundation: durable store + capture
- [ ] **T1** Assessment schema + `AssessmentStore` (insert / query+filters+paging / historyForMessage / prune) + `:memory:` tests _(deps: T0)_
- [ ] **T2** Enriched `runPipeline` return + label/threshold resolver from `Model` + `classify()` persists (UI-gated, best-effort) _(deps: T1)_

### ✅ Checkpoint A — Foundation
- [ ] Tests + `build`/`build:web` clean; assessments written durably on poll/pubsub/reclassify; survive restart. **Human review.**

## Phase 2 — Browse history + Dashboard fix
- [ ] **T3** `GET /api/assessments` (filters + cursor paging) + typed client _(deps: T2)_
- [ ] **T4** Reviewed Mail tab — History view (search/filter/table/infinite scroll) + nav _(deps: T3)_
- [ ] **T5** Dashboard "Recent activity" → `/api/assessments?limit=50` _(deps: T3)_

### ✅ Checkpoint B — Browse + Dashboard
- [ ] Operator can search/browse history; Dashboard activity durable across restarts. Tests/builds clean. **Human review.**

## Phase 3 — Detail view
- [ ] **T6** `GET /api/assessments/:messageId` + detail drawer (score bars + threshold line + Re-assess) _(deps: T4)_

### ✅ Checkpoint C1 — Detail
- [ ] Per-label scores vs thresholds visible. Tests/builds clean.

## Phase 4 — Search-backed Gmail picker
- [ ] **T7** `gmail.searchMessages` + `GET /api/messages/search` (bounded metadata fetch + `assessed` flag) + tests _(deps: T2)_
- [ ] **T8** Reviewed Mail — Find-in-Gmail view + Assess (reuse `/api/reclassify`) → detail drawer _(deps: T6, T7)_

### ✅ Checkpoint C2 — Picker
- [ ] Search Gmail → assess on demand → persisted. End-to-end works. **Human review.**

## Phase 5 — Retention + cleanup
- [ ] **T9** Retention wiring — `GST_ASSESSMENT_RETENTION_DAYS` (default 90) + boot prune + daily timer _(deps: T2)_
- [ ] **T10** Remove `ActivityBuffer`; drop `recentActivity` from `/api/health`; update docs + flip spec status _(deps: T5)_

### ✅ Checkpoint D — Complete
- [ ] Full suite + builds + lint green; docs updated. **Ready for review / ship.**

---

### Parallelizable once unblocked
- T4 ∥ T5 (after T3 defines the contract)
- T7 ∥ T4–T6 (after T2); T8 joins T6 + T7
