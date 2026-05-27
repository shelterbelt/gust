# Spec: Trainer Service

> Feature spec. The project master spec is [`/SPEC.md`](../../SPEC.md); the cloud
> topology this slots into is [`docs/deploy-suga-aws.md`](../deploy-suga-aws.md)
> and [`docs/cloud-migration/PROGRESS.md`](../cloud-migration/PROGRESS.md).

## Objective

Turn model training from a laptop-only batch chore (and the abandoned EKS
CronJob path) into a **standalone, always-on Trainer service** with its own
control HUD, deployable to Suga as a second container alongside the Worker.

**Why.** Training is today either run manually from a developer machine
(`make train && make publish`) or, in the superseded design, as a Kubernetes
`CronJob` triggered from the Worker HUD via the k8s API. That k8s coupling
(`src/ui/training/trainerControl.ts`, `deploy/cron-train.yaml`,
`deploy/rbac-trainer-trigger.yaml`, the `GST_TRAIN_CRONJOB` gate) is the only
reason this project ever needed a cluster — and a cluster is ~$100/mo idle for a
weekly job. The user wants an interactive control surface for training, which is
fundamentally a *service*, not a batch job. A long-running container with an
HTTP API + HUD answers that need with no Kubernetes at all.

**Primary user.** The repository owner (single operator), same person who uses
the Worker HUD.

**Decoupling.** The Trainer is 100% independent of the Worker. They share
exactly one seam — the S3 artifact bucket. The Trainer **writes**
`models/current.json` + `eval/latest.json` (+ versioned `models/model-v{N}.json`,
`eval/v{N}.json`); the Worker **polls** `current.json`'s ETag and hot-reloads.
No shared process, no shared volume, no direct API between the two services.

**Success looks like:**

- A `Dockerfile.trainer`-based service runs as a single always-on Suga container
  and serves a HUD at its own public HTTPS URL, behind Google sign-in.
- From the HUD the operator can: run the full pipeline end-to-end; run any
  individual step; review eval metrics; promote (publish) a trained model; or
  one-click train-and-publish — and watch run status + logs live.
- An in-process scheduler can run hands-off periodic retrains on a configurable
  cadence (replacing what the k8s CronJob did).
- Promoting a model causes the Worker to hot-reload it within its poll interval,
  with no restart and no redeploy.
- The Kubernetes control path is removed from the codebase; the Worker HUD keeps
  its read-only eval display and loses the (now-dead) training trigger.

## Tech Stack

Reuse the existing Python training package and venv; add a thin web layer over it.

| Concern | Choice | Notes |
|---|---|---|
| Language / runtime | Python 3.11 (existing `Dockerfile.trainer`) | No Node in this image. |
| Web framework | **FastAPI** + Uvicorn | Async; native to subprocess + polling; `TestClient` for tests. |
| HTML | **Jinja2** server-rendered + minimal vanilla-JS polling | A control panel, not an SPA — avoids dragging a Node build into a Python image. (Open question: match the Worker's React stack instead.) |
| Auth | **Authlib** (Google OAuth) + Starlette `SessionMiddleware` (signed cookie) | Ports the Worker HUD's Google-allowlist model into Python; see Auth below. |
| Scheduler | **APScheduler** (in-process) | Cron-style cadence; single replica, so in-process is sufficient. |
| Run orchestration | `asyncio` subprocess spawning the existing `make` targets | Fire-and-track; one active run at a time. |
| S3 | existing `boto3` path (`training/publish.py`) | Trainer holds a scoped **write** key. |
| ML pipeline | **unchanged** — `training/{pull_data,prepare,train,tune_thresholds,export,eval,publish}.py` via the Makefile | This spec adds a front door, not new ML. |

New dependencies (to `requirements.txt`): `fastapi`, `uvicorn[standard]`,
`jinja2`, `authlib`, `apscheduler`, `itsdangerous` (session signing),
`httpx` (OAuth + tests). Adding deps is an "ask first" boundary — itemized here
for approval as part of the spec.

## Commands

```bash
# Run the service locally (dev)
.venv/bin/uvicorn training.service.app:app --host 0.0.0.0 --port 8080 --reload
make trainer-serve                     # convenience wrapper for the above

# Tests (Python only; service tests live alongside the existing suite)
make test-py                           # pytest training/
.venv/bin/pytest training/service/tests -q

# Lint / typecheck
make lint-py                           # ruff check training/

# Image
make docker-build-trainer              # build gmail-smart-tagging-trainer:latest
make docker-push-trainer GHCR_OWNER=you TAG=v1   # buildx amd64 → GHCR (new target)

# The underlying pipeline (unchanged; the service shells out to these)
make train VERSION=N                   # pull-data → prepare → fit → tune → export
make publish VERSION=N                 # upload model-v{N}.json + current.json + eval/latest.json
make eval VERSION=N
```

## Project Structure

```
training/                      → existing ML pipeline package (UNCHANGED)
  pull_data.py prepare.py train.py tune_thresholds.py export.py eval.py publish.py
  service/                     → NEW: the web service layer
    __init__.py
    app.py                     → FastAPI app factory; mounts routes, auth, static, scheduler
    __main__.py                → `python -m training.service` entrypoint (uvicorn)
    config.py                  → env-var settings (port, OAuth, schedule, bucket) + validation
    auth.py                    → Google OAuth (Authlib) + session guard + email allowlist
    runs.py                    → RunManager: single-active-run lock, subprocess spawn, status, log capture
    operations.py              → the fixed operation→make-target allowlist + VERSION validation
    scheduler.py               → APScheduler wiring (cron cadence → train+publish)
    history.py                 → run-history + log persistence to the Suga volume
    templates/                 → Jinja2 HUD templates
    static/                    → HUD CSS + polling JS
    tests/                     → pytest: routes, auth guard, RunManager, operations, scheduler, validation
Dockerfile.trainer             → CHANGED: CMD now runs the service (was `make help`)
deploy/iam/trainer-policy.json → existing S3-write policy (reused as the service's key scope)
docs/trainer-service/SPEC.md   → this file
```

**Removed by this work** (k8s control path):
`src/ui/training/trainerControl.ts` + `tests/ui/trainerControl.test.ts`,
`registerTrainingControlRoutes` in `src/ui/routes/training.ts`,
`deploy/cron-train.yaml`, `deploy/rbac-trainer-trigger.yaml`, the
`GST_TRAIN_CRONJOB` gate + `@kubernetes/client-node` dependency. `registerEvalRoutes`
and the Worker HUD's read-only eval tab **stay**.

Run state/history persist to a Suga-managed volume (e.g. `/app/runs`): a
`history.jsonl` index plus one log file per run, so status survives restarts.

## Code Style

Mirror the existing codebase's port/adapter idiom (cf. `trainerControl.ts`): a
narrow, dependency-injected core that unit-tests without infrastructure, and a
thin adapter for the real side effect. Subprocesses and the clock are injected.

```python
# training/service/operations.py — fixed allowlist; no user string ever reaches the shell.
from dataclasses import dataclass

# Operation name → ordered make targets. The ONLY commands the service can run.
OPERATIONS: dict[str, tuple[str, ...]] = {
    "pull-data": ("pull-data",),
    "prepare":   ("prepare",),
    "fit":       ("fit",),
    "tune":      ("tune",),
    "export":    ("export",),
    "train":     ("train",),            # full pipeline
    "eval":      ("eval",),
    "publish":   ("publish",),          # promote
    "train+publish": ("train", "publish"),
}

def validate_version(raw: str) -> str:
    """VERSION is the only operator-supplied value; accept an int or YYYYMMDD only."""
    if not (raw.isdigit() and (len(raw) <= 6 or len(raw) == 8)):
        raise ValueError(f"invalid VERSION: {raw!r}")
    return raw


@dataclass(frozen=True)
class Run:
    id: str
    operation: str
    version: str
    status: str          # "active" | "succeeded" | "failed"
    started_at: str
    finished_at: str | None
```

```python
# training/service/runs.py — single-active-run guard; subprocess factory injected for tests.
class RunActiveError(RuntimeError):
    """Raised when a run is requested while one is already active (→ HTTP 409)."""


class RunManager:
    def __init__(self, spawn: Spawn, *, now=_utcnow):  # spawn injected → unit-testable
        self._spawn, self._now, self._active = spawn, now, None

    async def start(self, operation: str, version: str) -> Run:
        if self._active is not None:
            raise RunActiveError("a training run is already active")
        ...
```

Conventions: type hints throughout; `ruff` clean (`ruff.toml`); module docstrings
explaining the *why* (match the density in `trainerControl.ts` /
`Dockerfile.trainer`); no business logic in route handlers — they call the
core. Match the existing `GST_`-prefixed env-var naming.

## Testing Strategy

`pytest`, alongside the existing 100+ Python tests. Tests live in
`training/service/tests/`. The ML pipeline keeps its current coverage unchanged.
**No test ever runs a real training subprocess, calls Google, or writes S3** —
the spawn factory, clock, and OAuth/HTTP clients are injected/mocked.

| Level | What | Examples |
|---|---|---|
| Unit | `operations.validate_version` (accept/reject), the operation allowlist, `RunManager` lock | reject `; rm -rf`, reject empty, accept `20260526`; second `start()` raises `RunActiveError` |
| Unit | `auth` guard | unauthenticated → 302/401; signed-in non-allowlisted email → 403; allowlisted → pass |
| Route | FastAPI `TestClient` over `POST /api/runs`, `GET /api/runs`, `GET /api/runs/{id}/log` | active run → 409; status reflects mocked subprocess result; log streamed |
| Unit | `scheduler` | a cron tick enqueues `train+publish`; a tick while a run is active is skipped/queued (define which) |
| Unit | `history` | run index round-trips through the volume path |

Coverage expectation: every branch in `operations`, `runs`, `auth`, `scheduler`
is exercised. Verification gate before merge: `make verify` green (TS suite
unaffected; Python suite grows), `ruff` + `tsc` clean.

## Auth

Port the Worker HUD's model into Python (decision: *Port the Google OAuth
allowlist*). The HUD shells out to `make`, so this is remote-command-execution-
adjacent and warrants real per-user auth, not just network controls.

- Google OAuth **Web** client; redirect URI `https://TRAINER_HOST/auth/callback`.
  May reuse the Worker's client (add the second redirect URI) or use a new one.
- Signed session cookie (`itsdangerous` / Starlette `SessionMiddleware`); every
  `/api/*` and HUD route re-checks the session.
- Email **allowlist** (`GST_TRAINER_UI_ALLOWED_EMAILS`, CSV; defaults to the
  watched account). Only allowlisted, Google-verified emails sign in.

**Env vars** (all `Sensitive` where secret):

| Var | Meaning |
|---|---|
| `GST_TRAINER_UI_PUBLIC_URL` | origin; `/auth/callback` derived |
| `GST_TRAINER_UI_OAUTH_CLIENT_ID` / `_SECRET` | Google Web client |
| `GST_TRAINER_UI_SESSION_SECRET` | ≥32-char cookie-signing secret |
| `GST_TRAINER_UI_ALLOWED_EMAILS` | optional CSV allowlist |
| `GST_GMAIL_TOKEN` | OAuth token JSON for `pull-data` |
| `AWS_ACCESS_KEY_ID` / `_SECRET` / `AWS_REGION` | scoped **write** key (`trainer-policy.json`) |
| `GST_ARTIFACTS_BUCKET` | publish target bucket |
| `GST_TRAINER_SCHEDULE` | optional cron expr; unset = no auto-retrain |
| `GST_TRAINER_PORT` | optional; default `8080` |

## Boundaries

- **Always:** keep the Trainer independent of the Worker (S3 is the only seam);
  validate `VERSION` and map every operation through the fixed allowlist — no
  operator string reaches the shell; guard every route behind the session +
  allowlist; one active run at a time; size the container for the `fit`/`tune`
  peak; run `make verify` before commit.
- **Ask first:** adding dependencies (the list above is pre-approved by this
  spec); changing the S3 artifact layout or `current.json` contract (the Worker
  depends on it); changing the Worker HUD beyond removing the dead training
  trigger; the HUD frontend stack (Jinja2 vs. React — see Open Questions).
- **Never:** expose any endpoint that runs arbitrary commands or arbitrary make
  targets; commit secrets or OAuth tokens; give the Trainer key broader IAM than
  write-to-`models/*`+`eval/*`; run more than one replica (single-writer state);
  remove the Worker's read-only eval display.

## Success Criteria

1. `make docker-build-trainer` produces an image whose default command serves the
   HUD; `GET /healthz` returns 200.
2. Unauthenticated requests to any `/api/*` or HUD route are rejected; a
   non-allowlisted Google account gets 403; an allowlisted one signs in.
3. From the HUD the operator can trigger, and watch to completion with live logs:
   (a) a single step, (b) full `train`, (c) `eval`, (d) `publish`/promote,
   (e) one-click `train+publish`.
4. A second run requested while one is active returns HTTP 409.
5. `VERSION` inputs that aren't an int or `YYYYMMDD` are rejected before any
   subprocess starts (covered by a test).
6. With `GST_TRAINER_SCHEDULE` set, a scheduled tick runs `train+publish` without
   operator action; with it unset, no automatic run occurs.
7. After a successful `publish`, the running Worker hot-reloads the new
   `current.json` within its poll interval (no restart).
8. The Worker HUD's read-only eval tab still renders; the k8s trigger and all of
   `trainerControl.ts` / `cron-train.yaml` / `rbac-trainer-trigger.yaml` /
   `GST_TRAIN_CRONJOB` / `@kubernetes/client-node` are gone, and `make verify`
   is green.
9. `docs/deploy-suga-aws.md` gains a "Deploy the Trainer service" section and the
   manual-only framing in §6/§6a is updated to point at the service.

## Resolved Decisions

- **HUD frontend stack** → server-rendered **Jinja2 + vanilla JS** (Python image
  stays Node-free). *(approved 2026-05-26)*
- **Scheduler vs. active run collision** → a scheduled tick that fires while a
  run is active is **skipped + logged** (no queue). *(approved 2026-05-26)*
- **Log retention** → keep the **last 20 runs** on the volume; prune older.
  *(approved 2026-05-26)*
- **OAuth client** → **reuse the Worker's** Google Web client; add the Trainer's
  `https://TRAINER_HOST/auth/callback` as a second authorized redirect URI (no
  new client). *(approved 2026-05-26)*

## Open Questions

1. **Run history scope** — persist full per-run logs to the volume, or only the
   structured run index + a tail? Affects volume sizing. *(decide at T5)*
