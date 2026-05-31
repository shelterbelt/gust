# TODO: Trainer Service

Tracks [`tasks/plan.md`](./plan.md) and [`docs/trainer-service/SPEC.md`](../docs/trainer-service/SPEC.md). Check off as completed.

## Phase 1 — Foundation
- [x] **T1** Service skeleton + `config.py` + `require_session` guard seam + `/healthz` + `make trainer-serve` _(deps: none)_ — 12 tests; `make trainer-serve` boots, `/healthz`→200; ruff clean; full Py suite 117 green
- [x] **T2** `operations.py` — op→make-target allowlist + `validate_version` _(deps: none)_ — 25 tests; injection-shaped inputs rejected
- [x] **T3** `RunManager` — single-active lock + injected spawn + log capture + chain-stops-on-failure _(deps: none)_ — 8 tests; lifecycle driven without a real process

### ☑ Checkpoint A — Foundation (reached 2026-05-26)
- [x] `make test-py` green (150 passed), `ruff` clean; service boots (`/healthz`→200); lock/validation proven. **Awaiting human review before T4 wires routes.**

## Phase 2 — Core run path (headless)
- [x] **T4** Run routes: `POST /api/runs` (409 if active, 400 on bad VERSION), `GET /api/runs`, `GET /api/runs/{id}` + `/log` + real async `make` adapter _(deps: T1,T2,T3)_ — 10 tests (9 routes + make-adapter smoke)
- [x] **T5** Run history persistence to the volume + boot reload + retention (last 20, full logs) _(deps: T4)_ — 6 tests incl. survives-restart; wired via `GST_TRAINER_DATA_DIR`

### ☑ Checkpoint B — Core value headless (reached 2026-05-26)
- [x] Trigger→status→log via API; history survives restart. Full Py suite 165 green; ruff clean; boots with data_dir. **Awaiting human review before auth + UI.**

## Phase 3 — Auth + HUD (browser)
- [x] **T6** Auth port: Authlib Google OAuth + signed session + allowlist (fail-closed); real `require_session` replaces seam; create_app secure-by-default _(deps: T1)_ — 14 tests
- [x] **T7** HUD (Jinja2 + vanilla JS): per-op buttons (from OPERATIONS), VERSION field, live run+log panel, recent-runs list _(deps: T4,T6)_ — 2 tests; eval panel deferred to T8 (with its eval read)

### ☑ Checkpoint C — Full browser flow (reached 2026-05-26)
- [x] Auto-tested: unauth→login redirect, sign-in→session→`/api` 200, live status/log polling. Boots on real-auth path (`/`→login, `/static/*`→200, `/auth/login`→Google). Full suite 178 green; ruff clean. **Manual live click-through needs real Google creds (operator). Awaiting human review.**

## Phase 4 — Scheduler + eval
- [x] **T8** APScheduler (`GST_TRAINER_SCHEDULE`) → `train+publish`; skip+log if active; eval read (`GET /api/eval`) + HUD eval panel _(deps: T4,T7)_ — 8 tests; boots cleanly with schedule set. Follow-up: app logging config so APScheduler/scheduler INFO surfaces.

## Phase 5 — Containerize + cutover
- [x] **T9** `Dockerfile.trainer` CMD → serve app; `docker-push-trainer` target _(deps: T1)_ — amd64 image builds; container serves /healthz 200, /api/runs 401, /static 200, make+deps inside. (deps already in requirements across T1/T6/T7/T8)
- [x] **T10** Removed k8s control path: `trainerControl.ts`+test, `registerTrainingControlRoutes`, `main.ts` gate, `@kubernetes/client-node`, `cron-train.yaml`, `rbac-trainer-trigger.yaml`; **also** the web Training tab's trigger + `runTraining`/`fetchTrainingStatus`. Kept eval display _(deps: none)_ — make verify green
- [x] **T11** Docs: `deploy-suga-aws.md` §5b + intro/diagram/§0/§1/§3/§4/§6 reframe, §6a removed; README + setup.md + PROGRESS.md updated _(deps: T9,T10)_

### ☑ Checkpoint D — Complete (reached 2026-05-27)
- [x] `make verify` green (TS 264 / Python 186); image builds + serves; k8s path gone; eval display intact. **Awaiting final human review → ship.**

## Resolved decisions
- HUD = server-rendered Jinja2 + vanilla JS (no Node in the Python image).
- Scheduler collision = skip + log (no queue).
- Log retention = keep last 20 runs, prune older.
- OAuth = reuse the Worker's Google client; add the Trainer redirect URI.
- History scope = persist **full** per-run logs (one file per run), capped at last 20.

## Open questions
_(none outstanding)_
