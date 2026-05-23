# Cloud migration — implementation record

Companion to [`PLAN.md`](./PLAN.md). This is the living status; update it as work lands.

- **Branch:** `feat/initial-implementation`. Tasks 1–5 are committed (`5e76f43` token-via-env, `20d985f` cloud WIP). Tasks 6–7 + the poll-interval wiring are uncommitted in the working tree.
- **Last verified:** 2026-05-22 — `make verify` green: **122 TS tests (17 files), 103 Python tests, eslint + tsc clean**. `npm run build:prod` emits `dist/main.js` + `dist/cli/watch.js` with no test code.
- **Test baseline before this work:** 106 TS / 99 Python (so +16 TS, +4 Python added here).

## Task status

| # | Task | Status |
|---|------|--------|
| 1 | GCS module (`src/cloud/gcs.ts`) + `@google-cloud/storage` dep | ✅ done |
| 2 | `gs://` config source (`resolveConfigSource` / `loadConfigResolved`) | ✅ done |
| 3 | Live model hot-reload from GCS (`GcsModelSync` + `main.ts` wiring) | ✅ done |
| 4 | Trainer publishes model to GCS (`training/publish.py` + `make publish`) | ✅ done |
| 5 | Split worker + trainer Docker images | ✅ code done — `docker build` not yet run (no daemon this session) |
| 6 | GKE CronJob manifests (`deploy/cron-watch.yaml`, `deploy/cron-train.yaml`) | ✅ done — YAML parses; `kubectl` schema validation needs a live cluster |
| 7 | Deployment docs (`docs/deploy-suga-gcp.md`; update `docs/setup.md`) | ✅ done |

## Prior state folded into this working tree (pre-plan, also uncommitted)
`GST_GMAIL_TOKEN` support (token via env, file fallback) + `paths.secrets` made optional. Touches
`src/gmail/client.ts`, `src/config/types.ts`, `training/gmail.py`, `tests/gmail/client.test.ts`,
`training/tests/test_gmail.py`, `config/config.example.yml`, `docs/setup.md`, `docker-compose.yml`.
This is the secrets-via-env mechanism the cloud plan builds on.

## What landed (tasks 1–5)

**Created**
- `src/cloud/gcs.ts` — `parseGsUri`, `isGsUri`, `ObjectStore` interface, `createGcsStore`, `downloadObject`, `getGeneration`. Tests: `tests/cloud/gcs.test.ts` (8).
- `src/model/gcsSync.ts` — `GcsModelSync` (poll generation → download → `onChange`); `primeBaseline`, `start`, `stop`, `poll`. Also `resolvePollIntervalMs(env)` (parses `GST_MODEL_POLL_SECONDS`). Tests: `tests/model/gcsSync.test.ts` (6).
- `training/publish.py` — `publish(version, models_dir, bucket, client=None)` + `main()`. Tests: `training/tests/test_publish.py` (4).
- `tsconfig.build.json` — prod build (rootDir `src` → `dist/main.js`, no tests).
- `Dockerfile.worker` (two-stage Node), `Dockerfile.trainer` (Python).
- `deploy/cron-watch.yaml` (watch-renewer, worker image, daily), `deploy/cron-train.yaml` (trainer, weekly, `VERSION=$(date +%Y%m%d)`, train→publish). Task 6.
- `docs/deploy-suga-gcp.md` — full deploy walk-through: AR build/push, bucket+config, IAM/Workload Identity (with the Suga-WI confirm-or-fallback note), token Secret, Suga service config, CronJob apply, cloud smoke test, ops. Task 7.

**Modified**
- `package.json` — `+@google-cloud/storage`, `+"build:prod"` script. (`package-lock.json` updated.)
- `requirements.txt` — `+google-cloud-storage>=2.18`.
- `src/config/load.ts` — `resolveConfigSource()` + async `loadConfigResolved()`.
- `src/main.ts` — `loadConfigResolved`; initial GCS download + `GcsModelSync` when `GST_MODEL_URI` set (else `fs.watch` as before), interval from `resolvePollIntervalMs(process.env)`; sync stopped on shutdown.
- `src/cli/watch.ts`, `src/cli/reclassify.ts` — switched to `loadConfigResolved`.
- `tests/config/load.test.ts` — `gs://` download + local-path tests.
- `Makefile` — `+publish` target; `+docker-build-worker` / `+docker-build-trainer`.
- `docs/setup.md` — Docker section now points at the split images + `docs/deploy-suga-gcp.md`.
- `config/config.example.yml` — appended a cloud env-var reference block.

## Env vars introduced (all opt-in; unset = today's local behavior)
| Var | Side | Meaning |
|-----|------|---------|
| `GST_GMAIL_TOKEN` | TS + Py | OAuth token JSON inline (replaces the secrets file). |
| `GST_CONFIG` | TS | Now also accepts a `gs://…/config.yml` URI (was local path only). |
| `GST_MODEL_URI` | TS | `gs://…/current.json`; enables GCS model mirror + hot-reload. |
| `GST_MODEL_POLL_SECONDS` | TS | Model poll cadence; positive int seconds, else default 30s. |
| `GST_ARTIFACTS_BUCKET` | Py | Trainer publish target bucket. |

All planned code/docs/manifests for the migration (tasks 1–7) are now in the tree.

## Remaining work
1. **Task 5 verification:** run `make docker-build-worker` and `make docker-build-trainer` once a Docker daemon is available; confirm both images build. (Not done this session — no daemon.)
2. **Manifest cluster validation:** `deploy/*.yaml` parse as YAML, but `kubectl apply --dry-run` needs a live cluster for schema validation — do this against the target GKE cluster at deploy time.
3. **Open item (infra):** confirm Suga supports setting/annotating the pod KSA for Workload Identity; else use the SA-key-as-Sensitive-env fallback. Documented both paths in `docs/deploy-suga-gcp.md` §3.
4. **Commit:** tasks 6–7 + the poll-interval wiring are uncommitted. Decide commit/PR strategy.

## How to resume in a new session
1. Read [`PLAN.md`](./PLAN.md) then this file.
2. `make verify` — confirm the baseline above is still green.
3. Implementation is complete; remaining items are the Docker-daemon build check, cluster-side manifest validation, the Suga WI confirmation, and committing. Keep all GCS behavior opt-in — do not change default local behavior.
