# Cloud migration — implementation record

Companion to [`PLAN.md`](./PLAN.md). This is the living status; update it as work lands.

- **Branch:** `feat/initial-implementation` — nothing committed yet (entire migration is in the working tree).
- **Last verified:** 2026-05-21 — `make verify` green: **119 TS tests (17 files), 103 Python tests, eslint + tsc clean**. `npm run build:prod` emits `dist/main.js` + `dist/cli/watch.js` with no test code.
- **Test baseline before this work:** 106 TS / 99 Python (so +13 TS, +4 Python added here).

## Task status

| # | Task | Status |
|---|------|--------|
| 1 | GCS module (`src/cloud/gcs.ts`) + `@google-cloud/storage` dep | ✅ done |
| 2 | `gs://` config source (`resolveConfigSource` / `loadConfigResolved`) | ✅ done |
| 3 | Live model hot-reload from GCS (`GcsModelSync` + `main.ts` wiring) | ✅ done |
| 4 | Trainer publishes model to GCS (`training/publish.py` + `make publish`) | ✅ done |
| 5 | Split worker + trainer Docker images | ✅ code done — `docker build` not yet run (no daemon this session) |
| 6 | GKE CronJob manifests (`deploy/cron-watch.yaml`, `deploy/cron-train.yaml`) | ⬜ not started |
| 7 | Deployment docs (`docs/deploy-suga-gcp.md`; update `docs/setup.md`) | ⬜ not started |

## Prior state folded into this working tree (pre-plan, also uncommitted)
`GST_GMAIL_TOKEN` support (token via env, file fallback) + `paths.secrets` made optional. Touches
`src/gmail/client.ts`, `src/config/types.ts`, `training/gmail.py`, `tests/gmail/client.test.ts`,
`training/tests/test_gmail.py`, `config/config.example.yml`, `docs/setup.md`, `docker-compose.yml`.
This is the secrets-via-env mechanism the cloud plan builds on.

## What landed (tasks 1–5)

**Created**
- `src/cloud/gcs.ts` — `parseGsUri`, `isGsUri`, `ObjectStore` interface, `createGcsStore`, `downloadObject`, `getGeneration`. Tests: `tests/cloud/gcs.test.ts` (8).
- `src/model/gcsSync.ts` — `GcsModelSync` (poll generation → download → `onChange`); `primeBaseline`, `start`, `stop`, `poll`. Tests: `tests/model/gcsSync.test.ts` (3).
- `training/publish.py` — `publish(version, models_dir, bucket, client=None)` + `main()`. Tests: `training/tests/test_publish.py` (4).
- `tsconfig.build.json` — prod build (rootDir `src` → `dist/main.js`, no tests).
- `Dockerfile.worker` (two-stage Node), `Dockerfile.trainer` (Python).

**Modified**
- `package.json` — `+@google-cloud/storage`, `+"build:prod"` script. (`package-lock.json` updated.)
- `requirements.txt` — `+google-cloud-storage>=2.18`.
- `src/config/load.ts` — `resolveConfigSource()` + async `loadConfigResolved()`.
- `src/main.ts` — `loadConfigResolved`; initial GCS download + `GcsModelSync` when `GST_MODEL_URI` set (else `fs.watch` as before); sync stopped on shutdown.
- `src/cli/watch.ts`, `src/cli/reclassify.ts` — switched to `loadConfigResolved`.
- `tests/config/load.test.ts` — `gs://` download + local-path tests.
- `Makefile` — `+publish` target; `+docker-build-worker` / `+docker-build-trainer`.

## Env vars introduced (all opt-in; unset = today's local behavior)
| Var | Side | Meaning |
|-----|------|---------|
| `GST_GMAIL_TOKEN` | TS + Py | OAuth token JSON inline (replaces the secrets file). |
| `GST_CONFIG` | TS | Now also accepts a `gs://…/config.yml` URI (was local path only). |
| `GST_MODEL_URI` | TS | `gs://…/current.json`; enables GCS model mirror + hot-reload. |
| `GST_ARTIFACTS_BUCKET` | Py | Trainer publish target bucket. |

## Remaining work
1. **Task 5 verification:** run `make docker-build-worker` and `make docker-build-trainer` once a Docker daemon is available; confirm both images build.
2. **Task 6:** write `deploy/cron-watch.yaml` + `deploy/cron-train.yaml` (see PLAN §G). Placeholders for PROJECT_ID / bucket / KSA.
3. **Task 7:** write `docs/deploy-suga-gcp.md` (bucket + IAM/WI, Suga service config, CronJob apply, WI confirm-or-fallback) and update `docs/setup.md` Docker section. Consider noting `GST_MODEL_URI` / `GST_ARTIFACTS_BUCKET` in `config/config.example.yml`.
4. **Open item:** confirm Suga supports setting/annotating the pod KSA for Workload Identity; else use the SA-key-as-Sensitive-env fallback.
5. **Minor:** `GcsModelSync` poll interval is hardcoded to 30s (`intervalMs` default). Wire a `GST_MODEL_POLL_SECONDS` env if a different cadence is wanted.
6. **Commit:** none yet — decide commit/PR strategy for the combined token + migration work.

## How to resume in a new session
1. Read [`PLAN.md`](./PLAN.md) then this file.
2. `make verify` — confirm the baseline above is still green.
3. Pick up at **Task 6** (CronJob manifests), then **Task 7** (docs). Follow the same TDD rhythm used for tasks 1–4 (test → red → implement → green); tasks 6–7 are infra/docs with no unit tests.
4. Keep all GCS behavior opt-in — do not change default local behavior.
