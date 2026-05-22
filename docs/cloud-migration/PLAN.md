# Cloud migration plan — Suga / GKE

> **Status:** approved 2026-05-21, implementation in progress.
> Live status + resume instructions: [`PROGRESS.md`](./PROGRESS.md).

## Context

The service is being deployed to **Suga** (a BYOC control plane that runs workloads in the
user's own **GKE** cluster). The current monolith assumes a single Docker host: bind mounts for
config/model/secrets/data, host-cron for retraining + Pub/Sub watch renewal, and `ln -sfn` +
`fs.watch` model promotion. None of that survives the move to a managed GKE-backed platform.

We are restructuring into cloud-native components so that:
- **Config and model are pulled from a GCS bucket** — reconfigure/promote without rebuilding the image.
- **Buckets are readable only by the worker's identity** (Workload Identity, keyless).
- **Pub/Sub is retained** (lower latency than polling; the worker needs a GCP identity for the
  subscription anyway, which the bucket reuses).
- **Training and labeling are decoupled.** The hard-to-reason-about coupling disappears once the
  *only* interaction is the model artifact in the bucket: the trainer produces `current.json`, the
  worker consumes it. Training runs on its own schedule; the worker hot-reloads the result.

Backward compatibility: all GCS behavior is opt-in via env vars. With them unset, the app behaves
exactly as today (local paths), so the existing test suite and local dev are unaffected.

## Architecture

```
 Trainer (GKE CronJob, weekly)  ──upload──▶  gs://gst-artifacts/models/current.json  ──poll/read──▶  Worker
   pull Gmail → train → export                gs://gst-artifacts/config/config.yml    ──read(boot)──▶  (Suga service,
                                                                                                        1 replica)
 Watch-renewer (GKE CronJob, daily) ── users.watch ──▶ Pub/Sub topic ── push ──▶ subscription ──pull──▶ Worker
                                                                                       Worker ── label ──▶ Gmail
 Worker mutable state (cursor + deadletter) ──▶ small RWO Suga volume at /app/data
```

### Decisions (confirmed with user)
- **Split images**: slim Node worker (`node dist/main.js`) + Python trainer. Watch-renewer reuses the worker image.
- **Scheduled jobs = GKE CronJobs** in the Suga cluster (kubectl-applied; reuse cluster + Workload Identity + images).
- **Runtime state = small Suga volume** at `/app/data` (cursor + deadletter only; config/model come from GCS).
- **Model = live hot-reload** from the bucket (poll object generation → download → reload). Config = pulled at boot (restart to change; most config changes, e.g. subscription, imply a reconnect anyway).
- **Bucket auth = Workload Identity** (keyless). ⚠️ **Confirm with Suga** whether it lets you set the pod's KSA / annotate it; if not, fall back to a least-privileged SA key as a Suga *Sensitive* env var (`GOOGLE_APPLICATION_CREDENTIALS`).

## Implementation

### A. Split the image (`Dockerfile` → `Dockerfile.worker` + `Dockerfile.trainer`)
- **`Dockerfile.worker`**: `node:22-bookworm-slim`, two-stage; build stage runs `npm run build:prod` (tsc via `tsconfig.build.json` → `dist/`), runtime stage `npm ci --omit=dev` + compiled JS only; `CMD ["node","dist/main.js"]`. No Python/Make/`training/`.
- **`Dockerfile.trainer`**: `python:3.11-bookworm` + `requirements-dev.txt` venv + `training/` + `Makefile`; entrypoint runs `make train` / `make publish`.
- Both built and pushed to **Artifact Registry**. Suga deploys the worker either by building `Dockerfile.worker` from GitHub or by referencing the Artifact Registry image; CronJobs reference the AR images.
- The combined `Dockerfile` is kept for local `make docker-verify` / `docker-train`.

### B. Pull config + model from GCS (new `src/cloud/gcs.ts`)
- Add dependency `@google-cloud/storage` (authenticates via ADC → Workload Identity, same as `@google-cloud/pubsub`).
- `src/cloud/gcs.ts`: `parseGsUri` + `isGsUri` + narrow `ObjectStore` interface + `createGcsStore` + `downloadObject` + `getGeneration`.
- **Config**: `GST_CONFIG` accepts a `gs://` URI. `resolveConfigSource()` downloads it to a temp file at boot, then the **unchanged** `loadConfig()` reads that path. New async `loadConfigResolved()` is used by `main.ts`, `cli/watch.ts`, `cli/reclassify.ts`.
- **Model**: new env `GST_MODEL_URI` (`gs://…/current.json`). When set, `GcsModelSync` keeps `cfg.paths.model` (a local cache path) fresh; when unset, today's local-path behavior is unchanged.

### C. Live model hot-reload from GCS (new `src/model/gcsSync.ts`, reuses `ModelHotReloader`)
- `GcsModelSync` polls `getGeneration(GST_MODEL_URI)`; on change, downloads to `cfg.paths.model` and calls the already-public `reloader.reload()` (`src/model/hotReload.ts`) — reusing the validate-and-swap path.
- Wired in `src/main.ts run()`: initial download when `GST_MODEL_URI` set, `GcsModelSync` started instead of `fs.watch`, stopped in the shutdown hook.

### D. Trainer publishes the artifact to GCS (`training/publish.py` + `make publish`)
- `google-cloud-storage` added to `requirements.txt`.
- `training/publish.py`: upload `models/model-v{N}.json` + overwrite `gs://$GST_ARTIFACTS_BUCKET/models/current.json` (a copy — no symlinks in object storage). Bucket from `--bucket`/`$GST_ARTIFACTS_BUCKET`.
- `make publish VERSION=N` — kept separate from `make train` so operators review `make eval` before promoting; the trainer CronJob chains train + publish.

### E. Runtime-state volume (no code change)
- Keep `cfg.paths.state` → `/app/data/state` for `history.json` + `deadletter.jsonl`. In Suga: attach a 1 GiB volume at `/app/data`, replicas = 1. `HistoryStateStore` + deadletter writer already `mkdir -p`.

### F. IAM + Workload Identity (infra; documented in deploy guide)
- Bucket `gst-artifacts`: uniform bucket-level access ON, public access prevention ON.
- GSA `gst-worker@…`: `roles/storage.objectViewer` on bucket + `roles/pubsub.subscriber` on subscription.
- GSA `gst-trainer@…`: `roles/storage.objectAdmin` on bucket.
- Workload Identity: bind each GSA to its KSA (`roles/iam.workloadIdentityUser`) + annotate the KSA. Gmail access stays via OAuth `GST_GMAIL_TOKEN`, independent of GCP IAM.

### G. GKE CronJobs (`deploy/cron-watch.yaml`, `deploy/cron-train.yaml`)
- **Watch-renewer**: worker image, `command: ["node","dist/cli/watch.js"]`, daily (`0 9 * * *`), env `GST_CONFIG` + `GST_GMAIL_TOKEN`, KSA = `gst-worker`.
- **Trainer**: trainer image, `make train VERSION=…` then `make publish VERSION=…`, weekly (`0 9 * * 0`), env `GST_ARTIFACTS_BUCKET` + `GST_GMAIL_TOKEN`, KSA = `gst-trainer`, `concurrencyPolicy: Forbid`.

### H. Docs
- New `docs/deploy-suga-gcp.md`: bucket + IAM/WI setup, Suga service config (volume, env), CronJob apply, the Suga-WI confirm-or-fallback note.
- Update `docs/setup.md` "Running with Docker" to point at the split images + the cloud doc.

## Verification
- **TDD per unit** (mock `@google-cloud/storage`): config download from `gs://`, model sync generation-change → `reload()`, no-env fallback to local paths. `training/tests/test_publish.py` mocks the storage client.
- **Backward compat**: full `make verify` green with all GCS env unset.
- **Local integration**: run worker against a fake GCS (`fake-gcs-server`) + Pub/Sub emulator; confirm boot pull + message processing + hot-swap on `current.json` generation change.
- **Cloud smoke**: deploy worker on Suga (volume + env + WI); `kubectl apply` both CronJobs; trigger watch CronJob (expect `Watch registered`); trigger trainer (expect new `current.json` + worker hot-reload within the poll interval); `curl /healthz`.

## Open item
Confirm Suga can set/annotate the pod's Kubernetes service account for Workload Identity. If not, use the SA-key-as-Sensitive-env-var fallback (decision F).
