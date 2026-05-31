# Cloud migration — implementation record

Companion to [`PLAN.md`](./PLAN.md). This is the living status; update it as work lands.

> **Superseded re: training (2026-05-27, updated 2026-05-31).** The trainer is no
> longer a manual/EKS-CronJob batch job. It's now a standalone **trainer service**
> (FastAPI HUD + API) — see [`docs/trainer-service/`](../trainer-service/SPEC.md)
> and §5b of [`deploy-suga-aws.md`](../deploy-suga-aws.md). It was prototyped on
> Suga as a second container, but Suga suits the worker's steady long-running load
> better than the trainer's bursty `fit`/`tune` runs, so the trainer now deploys
> on a **general container host** (homelab/EC2/ECS/any PaaS) — or you retrain
> **manually** (`make train && make publish`). Only the **worker + ops HUD** runs
> on Suga. The k8s control path (`trainerControl.ts`, `cron-train.yaml`,
> `rbac-trainer-trigger.yaml`, `GST_TRAIN_CRONJOB`, `@kubernetes/client-node`)
> has been removed; the worker keeps eval display only. The notes below about the
> EKS CronJob + HUD trigger are historical.

- **Branch:** `feat/initial-implementation`. Tasks 1–5 are committed (`5e76f43` token-via-env, `20d985f` cloud WIP). Tasks 6–7 + the poll-interval wiring are uncommitted in the working tree.
- **Last verified:** 2026-05-22 — `make verify` green: **122 TS tests (17 files), 103 Python tests, eslint + tsc clean**. `npm run build:prod` emits `dist/main.js` + `dist/cli/watch.js` with no test code.
- **Test baseline before this work:** 106 TS / 99 Python (so +16 TS, +4 Python added here).

## Direction change — 2026-05-24: AWS + Suga split (supersedes the GCP-only plan)

Reorganized to minimize multi-cloud. GCP is now **only** the Gmail API + OAuth (no GCP infra). Topology:
- **Suga:** one container — poller + classification + API + same-origin SPA (HUD). Auth unchanged (first-party session cookie). Reads model + eval from S3; polls Gmail. Config via a Suga secret (local path), **not** S3.
- **AWS:** S3 bucket for model + eval artifacts; trainer as an **EKS CronJob** (GHCR image, S3 write via IRSA).
- **Images:** served from **GHCR**, not Artifact Registry.

Implications for the tasks below:
- **Transport = polling** by default. Pub/Sub is kept as a tested, config-selectable opt-in (decision 2026-05-24); the watch-renewer CronJob (`deploy/cron-watch.yaml`) is deleted since it exists only for Pub/Sub push.
- **Storage = S3.** Add `src/cloud/s3.ts` behind the existing `ObjectStore`; make URI handling scheme-aware (`s3://`); `getGeneration` uses the S3 ETag. Rewrite `training/publish.py` to boto3. Swap deps (`@aws-sdk/client-s3`, `boto3`; drop `@google-cloud/storage`, `@google-cloud/pubsub`, `google-cloud-storage`).
- **HUD training trigger:** eval metrics display only (read from S3); no in-HUD trigger — the k8s trigger in `trainerControl.ts` can't reach an AWS cluster from Suga. `main.ts:269-287` already self-disables those routes when `GST_TRAIN_CRONJOB` is unset.
- **Suga worker → S3 auth:** scoped read-only IAM access key in a Suga secret (or OIDC federation as the keyless alternative).

The tasks-1–7 table below was the GCP/GCS/Pub-Sub plan; it stays as history. The S3/polling delta in the message above supersedes it.

### Confirmed Suga capabilities → task-6 deploy decisions (2026-05-24)
Answers from the user's Suga test-drive account (individual, **not** enterprise):
- **Suga-into-your-EKS:** enterprise-only → not available here. So the worker runs on **Suga-managed infra, outside EKS** ⇒ no IRSA for the worker; it reaches S3 with a **scoped read-only IAM access key** injected as Suga env secrets (`AWS_ACCESS_KEY_ID/SECRET/REGION`).
- **Secrets as env vars:** yes (the access-key + `GST_GMAIL_TOKEN` + OAuth/UI secrets path).
- **Managed persistent volume:** yes → mount it at `cfg.paths.state` for the poll cursor / deadletter / overrides (no need to move that state to S3).
- **Stable public HTTPS URL:** yes → `GST_UI_PUBLIC_URL` + matching `/auth/callback` redirect URI in the Google OAuth client.
- **GHCR pull creds:** yes, via the Suga PaaS UI.
- **Egress:** assumed open (Gmail, S3, Google OAuth) — verify if Suga sandboxes egress.

**Trainer = manual/local** (revised 2026-05-24, after the cost check): run `make train && make publish` from your machine — EKS for a weekly job is ~$100/mo idle (control plane + NAT), not worth it. `make publish` writes to S3 with your own AWS identity (attach `deploy/iam/trainer-policy.json` to your CLI user if not admin). The EKS CronJob (`deploy/cron-train.yaml`) + `rbac-trainer-trigger.yaml` are kept as an **optional automation** path (docs §6a), not the default. HUD trigger stays disabled (eval-display-only, task 4).

### S3/Suga task status
| # | Task | Status |
|---|------|--------|
| 1 | Scheme-aware object store: `src/cloud/objectStore.ts` (seam + `gs://`/`s3://` dispatch), `s3.ts` (ETag = change token), trimmed `gcs.ts`; call sites re-pointed (`config/load.ts`, `model/gcsSync.ts`, `ui/training/eval.ts`, `main.ts`); `isGsUri`→`isObjectUri` at decision points. `+@aws-sdk/client-s3`. | ✅ done — verify green (231 TS / 105 Py) |
| 2 | Polling = default (`notification` schema default + flipped example config); deleted `deploy/cron-watch.yaml`. Pub/Sub code kept as opt-in. | ✅ done — verify green (232 TS / 105 Py) |
| 3 | `training/publish.py` → boto3 (`upload_file`, returns `s3://`); test mocks the S3 client; `+boto3>=1.34`. `google-cloud-storage` now unused on the Py side (task 5 removes it). | ✅ done — verify green (232 TS / 105 Py) |
| 4 | Split routes into `registerTrainingControlRoutes` (k8s trigger, gated on `GST_TRAIN_CRONJOB`) + `registerEvalRoutes` (gated on `GST_EVAL_URI`, gs://or s3://). `readEval(uri)` is now scheme-aware; SPA shows eval even when the trigger is off. `GST_ARTIFACTS_BUCKET` is now trainer-only. | ✅ done — verify green (233 TS / 105 Py) |
| 5 | Removed `@google-cloud/storage` + `google-cloud-storage`; deleted `src/cloud/gcs.ts` + its test. `objectStore.ts` is now S3-only (seam kept). `@google-cloud/pubsub` retained (opt-in). NOTE: `gcsSync.ts`/`GcsModelSync` name is now legacy (syncs from S3) — cosmetic rename deferred. | ✅ done — verify green (224 TS / 105 Py) |
| 6 | `cron-train.yaml`→EKS/GHCR/IRSA; `deploy/iam/{trainer,worker}-policy.json`; new `docs/deploy-suga-aws.md` (replaces the deleted GCP guide); rbac-trigger marked in-cluster-only; README/setup/config-example refs updated. Worker config now via `GST_CONFIG=s3://`. | ✅ done — docs/manifests (not verify-covered); apply against live S3/EKS/Suga |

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
