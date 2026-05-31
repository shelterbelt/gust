# Implementation Plan: Trainer Service

Companion to [`docs/trainer-service/SPEC.md`](../docs/trainer-service/SPEC.md).
Status: **draft — awaiting review**. Prepared 2026-05-26.

> Replaces the prior (completed) Assessment History scratch in this file; that
> work's permanent record is in `docs/assessment-history/`. Recoverable via git.

## Overview

Stand up a long-running **Trainer service** (FastAPI + Jinja2 HUD) over the
existing `training/` pipeline, deployable as a second Suga container independent
of the Worker — sharing only the S3 artifact bucket. The HUD lets the operator
run any pipeline step, the full pipeline, eval, publish/promote, or one-click
train+publish, watching status + logs live; an in-process APScheduler can run
hands-off periodic retrains. In the same effort, retire the Kubernetes control
path from the Worker (`trainerControl.ts` & friends), keeping the Worker's
read-only eval display.

## Architecture Decisions

- **Service, not batch.** A control surface must be reachable, so the trainer is
  an always-on service. This is the deliberate move away from k8s `CronJob`
  (which only ever existed to *schedule a batch job* and forced a ~$100/mo
  cluster). Self-scheduling moves in-process (APScheduler).
- **Front door only — pipeline unchanged.** The service shells out to the
  existing `make` targets via a fixed operation→target allowlist. No ML code
  changes. `VERSION` is the sole operator-supplied value and is strictly
  validated; nothing else reaches the shell.
- **Port/adapter idiom (matches the codebase).** Core logic (`operations`,
  `runs`, `auth`, `scheduler`) takes injected seams (subprocess spawn, clock,
  OAuth exchange/userinfo) so it unit-tests without a real subprocess, Google, or
  S3 — mirroring `trainerControl.ts`'s injected `K8sBatch`.
- **Guard seam from day one.** Routes depend on a `require_session` dependency
  from the first task (permissive dev default), replaced by the real Google-OAuth
  guard in Task 6 — so no route is ever built unguarded-by-design and no
  throwaway wiring is needed.
- **Single replica.** In-memory active-run state + a single-writer volume for
  run history; never scale beyond one replica.
- **S3 is the only Worker seam.** Trainer holds a scoped **write** key
  (`deploy/iam/trainer-policy.json`); `publish` writes `current.json`, the Worker
  hot-reloads on ETag change. Unchanged contract.

## Dependency Graph

```
T1 skeleton + config + guard-seam + /healthz
 ├── T2 operations (allowlist + VERSION validation)   [pure]
 ├── T3 RunManager (lock + injected spawn + logs)      [pure]
 │     └── T4 run routes (POST/GET /api/runs, log)  ← depends T1,T2,T3
 │           └── T5 run history persistence (volume)
 ├── T6 auth port (replaces guard seam)            ← depends T1
 │     └── T7 HUD (Jinja2 + JS, behind auth)        ← depends T4,T6
 │           └── T8 scheduler + eval display        ← depends T4,T7
 └── T9 containerize (Dockerfile/Makefile/deps)     ← depends T1 (finalize after T8)

T10 remove k8s control path (TS/Worker side)  — INDEPENDENT, parallelizable
T11 docs (deploy-suga-aws Trainer section)     ← depends T9,T10
```

## Task List

### Phase 1 — Foundation

#### Task 1: Service skeleton, config, guard seam, healthz
**Description:** Create the `training/service/` package: FastAPI app factory
(`app.py`), `config.py` (parse + validate the `GST_TRAINER_*` / AWS / Gmail env
vars), `__main__.py` (uvicorn entrypoint), an unauthenticated `GET /healthz`, and
a `require_session` dependency *seam* with a permissive dev default. Add a
`trainer-serve` Makefile target.
**Acceptance criteria:**
- [ ] `uvicorn training.service.app:app` boots; `GET /healthz` → 200.
- [ ] `config.py` raises a clear error when a required var is missing/invalid.
- [ ] `require_session` exists as an injectable dependency (dev default allows).
**Verification:**
- [ ] `pytest training/service/tests/test_config.py` (missing/invalid env cases).
- [ ] Manual: `make trainer-serve` then `curl localhost:8080/healthz` → 200.
**Dependencies:** None
**Files:** `training/service/{__init__,app,config,__main__}.py`, `training/service/tests/test_config.py`, `Makefile`
**Scope:** M

#### Task 2: Operations allowlist + VERSION validation
**Description:** `operations.py` — the fixed operation→make-target map (the only
commands the service can run) and `validate_version` (int or `YYYYMMDD` only).
Pure logic, no I/O.
**Acceptance criteria:**
- [ ] Every spec operation maps to its `make` target(s); unknown op rejected.
- [ ] `validate_version` rejects empty, non-numeric, and injection-y inputs;
      accepts a small int and `YYYYMMDD`.
**Verification:**
- [ ] `pytest training/service/tests/test_operations.py` (accept/reject table).
**Dependencies:** None
**Files:** `training/service/operations.py`, `training/service/tests/test_operations.py`
**Scope:** S

#### Task 3: RunManager core
**Description:** `runs.py` — `RunManager` with a single-active-run lock
(`RunActiveError`), an **injected** async spawn factory, status transitions
(active→succeeded/failed), and in-memory log capture. No real subprocess in tests.
**Acceptance criteria:**
- [ ] `start()` while a run is active raises `RunActiveError`.
- [ ] A completed fake run reports succeeded/failed per exit code; logs captured.
- [ ] Chained ops (`train+publish`) stop on first failure.
**Verification:**
- [ ] `pytest training/service/tests/test_runs.py` (fake spawn; lock; chaining).
**Dependencies:** None (consumed by T4)
**Files:** `training/service/runs.py`, `training/service/tests/test_runs.py`
**Scope:** M

### Checkpoint A — Foundation
- [ ] `make test-py` green; `ruff` clean.
- [ ] Service boots; core run/lock/validation logic proven by unit tests.
- [ ] **Human review** before wiring routes.

### Phase 2 — Core run path (headless vertical slice)

#### Task 4: Run routes
**Description:** Mount `POST /api/runs` (validate VERSION → start op → 409 if
active), `GET /api/runs` (list, most-recent-first), `GET /api/runs/{id}/log`.
Wire the real `make`-subprocess adapter (`asyncio.create_subprocess_exec`,
non-blocking) in the app; tests use the fake spawn via `TestClient`. All routes
behind the `require_session` seam.
**Acceptance criteria:**
- [ ] Trigger an op (mocked) → poll status to completion → fetch its log.
- [ ] Second run while one active → HTTP 409.
- [ ] Invalid VERSION → 400 *before* any subprocess starts.
**Verification:**
- [ ] `pytest training/service/tests/test_routes.py` (TestClient; 409; 400; log).
**Dependencies:** T1, T2, T3
**Files:** `training/service/app.py` (route mounting), `training/service/tests/test_routes.py`
**Scope:** M

#### Task 5: Run history persistence
**Description:** `history.py` — persist a run index (`history.jsonl`) + one log
file per run to the Suga volume; `RunManager` reloads recent runs on boot;
retention keeps the last N (default 20 — see Open Questions).
**Acceptance criteria:**
- [ ] Run index + logs round-trip through the volume path (reopen reads them).
- [ ] Retention prunes beyond N; survives a simulated restart.
**Verification:**
- [ ] `pytest training/service/tests/test_history.py` (round-trip; prune; reload).
**Dependencies:** T4
**Files:** `training/service/history.py`, `training/service/runs.py`, `training/service/tests/test_history.py`
**Scope:** M

### Checkpoint B — Core value works headless
- [ ] `make test-py` green. Full run lifecycle (trigger→status→log) works via API;
      history survives restart.
- [ ] **Human review** before adding auth + UI.

### Phase 3 — Auth + HUD (browser vertical slice)

#### Task 6: Auth port (Google OAuth + allowlist)
**Description:** `auth.py` — port the Worker's flow (`src/ui/auth.ts`) to Python:
Authlib Google OAuth, signed session cookie (`itsdangerous`/Starlette
`SessionMiddleware`), email allowlist, and the real `require_session` replacing
the seam. Inject the code-exchange + userinfo fetch so tests skip Google.
Routes: `/auth/login`, `/auth/callback`, `/auth/logout`.
**Acceptance criteria:**
- [ ] Unauthenticated `/api/*` → 401; signed-in non-allowlisted → 403;
      allowlisted, email-verified → passes.
- [ ] Callback issues a signed cookie; logout clears it.
**Verification:**
- [ ] `pytest training/service/tests/test_auth.py` (injected exchange/userinfo;
      401/403/pass; cookie sign/verify).
**Dependencies:** T1
**Files:** `training/service/auth.py`, `training/service/app.py`, `training/service/tests/test_auth.py`
**Scope:** M

#### Task 7: HUD (Jinja2 + JS)
**Description:** Server-rendered HUD behind auth: buttons for each per-step op,
full `train`, `eval`, `publish`/promote, and one-click `train+publish`; a VERSION
field; a live run panel polling `GET /api/runs` + `/log`; and an eval-metrics
panel. Minimal vanilla JS, no Node build.
**Acceptance criteria:**
- [ ] Signed-in operator can trigger each operation and watch it to completion
      with streaming log + final status.
- [ ] Unauthenticated load redirects to `/auth/login`.
**Verification:**
- [ ] `pytest training/service/tests/test_routes.py::test_hud_requires_auth`.
- [ ] Manual (browser): sign in, run `eval` (fast), confirm live log + status.
**Dependencies:** T4, T6
**Files:** `training/service/templates/*`, `training/service/static/*`, `training/service/app.py`
**Scope:** M

### Checkpoint C — Full browser flow
- [ ] Sign-in → trigger → live status/log works end-to-end in a browser.
- [ ] **Human review** before scheduler + cutover.

### Phase 4 — Scheduler + eval display

#### Task 8: Scheduler + eval read
**Description:** `scheduler.py` — APScheduler reads `GST_TRAINER_SCHEDULE` (cron);
on tick, run `train+publish`; if a run is active, **skip + log** (no queue,
per the resolved decision). Add the eval-read used by the HUD's eval panel
(reads the just-produced eval artifact). Unset schedule → no scheduler.
**Acceptance criteria:**
- [ ] A tick while idle starts `train+publish`; a tick while active is skipped + logged.
- [ ] Unset `GST_TRAINER_SCHEDULE` → scheduler inert.
**Verification:**
- [ ] `pytest training/service/tests/test_scheduler.py` (idle tick starts; busy tick skips).
**Dependencies:** T4, T7
**Files:** `training/service/scheduler.py`, `training/service/app.py`, `training/service/tests/test_scheduler.py`
**Scope:** M

### Phase 5 — Containerize + cutover

#### Task 9: Containerize the service
**Description:** Change `Dockerfile.trainer` `CMD` to serve the app (was
`make help`); add deps to `requirements.txt` (`fastapi`, `uvicorn[standard]`,
`jinja2`, `authlib`, `apscheduler`, `itsdangerous`, `httpx`); add a
`docker-push-trainer` Makefile target (buildx amd64 → GHCR).
**Acceptance criteria:**
- [ ] `make docker-build-trainer` builds; container's default command serves
      `/healthz` → 200.
- [ ] `requirements.txt` installs cleanly in the image.
**Verification:**
- [ ] `make docker-build-trainer` then run container; `curl /healthz` → 200.
**Dependencies:** T1 (content finalized after T8)
**Files:** `Dockerfile.trainer`, `requirements.txt`, `Makefile`
**Scope:** S

#### Task 10: Remove the k8s control path (Worker/TS side) — *parallelizable*
**Description:** Delete `src/ui/training/trainerControl.ts` +
`tests/ui/trainerControl.test.ts`; drop `registerTrainingControlRoutes` from
`src/ui/routes/training.ts` and its test; remove the `GST_TRAIN_CRONJOB` block in
`src/main.ts:353-366` and the now-unused imports; remove
`@kubernetes/client-node` from `package.json`; delete `deploy/cron-train.yaml`
and `deploy/rbac-trainer-trigger.yaml`. **Keep** `registerEvalRoutes` and the
Worker HUD's eval display.
**Acceptance criteria:**
- [ ] No remaining references to the removed symbols (`grep` clean).
- [ ] Worker eval display still mounts (`GST_EVAL_URI` path intact).
**Verification:**
- [ ] `make verify` green (TS tests + tsc + eslint clean).
- [ ] `grep -rn "GST_TRAIN_CRONJOB\|trainerControl\|kubernetes/client-node" src tests package.json` → empty.
**Dependencies:** None (independent of the Python service; can run in parallel)
**Files:** `src/main.ts`, `src/ui/routes/training.ts`, `src/ui/training/trainerControl.ts` (del), `tests/ui/trainerControl.test.ts` (del), `tests/ui/trainingRoutes.test.ts`, `package.json`, `deploy/cron-train.yaml` (del), `deploy/rbac-trainer-trigger.yaml` (del)
**Scope:** M

#### Task 11: Docs
**Description:** Add a "Deploy the Trainer service" section to
`docs/deploy-suga-aws.md` (image, env vars, IAM write key, OAuth client, schedule);
update §6/§6a (manual-only → service) and remove the k8s-trigger caveat in §5;
note the change in `docs/cloud-migration/PROGRESS.md`.
**Acceptance criteria:**
- [ ] Deploy guide documents the second service end-to-end; no stale k8s-trigger text.
**Verification:**
- [ ] Manual read-through; links resolve.
**Dependencies:** T9, T10
**Files:** `docs/deploy-suga-aws.md`, `docs/cloud-migration/PROGRESS.md`
**Scope:** S

### Checkpoint D — Complete
- [ ] `make verify` green (TS + Python). All SPEC success criteria met.
- [ ] Trainer image builds + serves; Worker k8s path gone, eval display intact.
- [ ] **Human review** → ship.

## Risks and Mitigations
| Risk | Impact | Mitigation |
|------|--------|------------|
| OAuth port fiddliness (Authlib config) | Med | Inject code-exchange + userinfo (like the TS version); unit-test without Google. Highest-unknown task — flagged but placed after core value proven. |
| Long subprocess blocks the event loop | Med | `asyncio.create_subprocess_exec`, stream stdout async; never block the request thread. |
| Shell-exec surface (HUD runs `make`) | High | Fixed op allowlist + strict `VERSION` validation; nothing else reaches the shell; every route auth-guarded from T1. |
| Container sized for idle, not the `fit` peak | Low/infra | Size the Suga instance for `fit`/`tune` peak (noted in deploy docs). |
| Removing k8s path breaks Worker build | Low | Removal scope already grep-mapped; `make verify` gate. |
| Two services, two OAuth redirect URIs | Low | Reuse the Worker's Google client + add a redirect URI, or a dedicated client (Open Question 2). |

## Resolved
- **Log retention** → keep last **20** runs, prune older.
- **OAuth client** → reuse the Worker's Google Web client; add the Trainer's
  `/auth/callback` as a second redirect URI (T6).

## Open Questions
1. **History scope** — persist full per-run logs, or index + tail only (volume
   sizing)? *Decide at T5.*
