# Deploying to GKE via Suga

How to run gmail-smart-tagging on **Suga** (a BYOC control plane that runs your
workloads in your own **GKE** cluster), with config and model pulled from a
**GCS** bucket and scheduled jobs as **GKE CronJobs**.

Architecture and the decisions behind it are in
[`cloud-migration/PLAN.md`](./cloud-migration/PLAN.md). This guide is the
operational walk-through. For local / single-host Docker, see
[`setup.md`](./setup.md) instead.

```
 Trainer CronJob (weekly)  ──upload──▶  gs://BUCKET/models/current.json  ──poll/read──▶  Worker
   pull → train → publish               gs://BUCKET/config/config.yml    ──read(boot)──▶  (Suga service, 1 replica)
 Watch-renewer CronJob (daily) ── users.watch ──▶ Pub/Sub topic ── push ──▶ subscription ──pull──▶ Worker
                                                                                  Worker ── label ──▶ Gmail
 Worker state (cursor + deadletter) ──▶ small RWO Suga volume at /app/data
```

Everything GCS-related is opt-in via env vars; with them unset the app runs on
local paths exactly as in `setup.md`.

Substitute throughout:

| Placeholder | Meaning |
|-------------|---------|
| `PROJECT_ID` | GCP project hosting Pub/Sub, GCS, Artifact Registry |
| `REGION` | e.g. `us-central1` |
| `REPO` | Artifact Registry repository name |
| `BUCKET` | GCS bucket name, e.g. `gst-artifacts` |
| `TAG` | image tag, e.g. a git SHA |

---

## 0. Prerequisites

- A GKE cluster registered with Suga, and `kubectl` pointed at it.
- `gcloud` authenticated against `PROJECT_ID`.
- OAuth completed once (locally) so you have an authorized-user token JSON — see
  [`setup.md` §5](./setup.md). In the cloud this token is supplied via the
  `GST_GMAIL_TOKEN` env var (a Kubernetes Secret), not a mounted file.
- A working local `make verify` (the images build the same artifacts).

---

## 1. Build and push the images

Two images: a slim Node **worker** (the long-running service, reused by the
watch-renewer) and a Python **trainer** (the weekly CronJob).

```bash
# Artifact Registry repo (once)
gcloud artifacts repositories create REPO \
  --repository-format=docker --location=REGION

gcloud auth configure-docker REGION-docker.pkg.dev

# Build (Makefile targets pin linux/amd64) and tag for AR
make docker-build-worker
make docker-build-trainer

WORKER=REGION-docker.pkg.dev/PROJECT_ID/REPO/gmail-smart-tagging-worker:TAG
TRAINER=REGION-docker.pkg.dev/PROJECT_ID/REPO/gmail-smart-tagging-trainer:TAG

docker tag gmail-smart-tagging-worker:latest  "$WORKER"  && docker push "$WORKER"
docker tag gmail-smart-tagging-trainer:latest "$TRAINER" && docker push "$TRAINER"
```

Suga can instead build `Dockerfile.worker` from your GitHub repo; either way the
CronJobs in `deploy/` reference the Artifact Registry images.

---

## 2. Create the bucket and upload config

```bash
gcloud storage buckets create gs://BUCKET \
  --location=REGION \
  --uniform-bucket-level-access \
  --public-access-prevention
```

Prepare a cloud `config.yml` from
[`config/config.example.yml`](../config/config.example.yml). Two changes vs.
local:

- **Omit `paths.secrets`** — the OAuth token comes from `GST_GMAIL_TOKEN`.
- Keep `paths.model: models/current.json` — that local path is the cache the
  worker mirrors the bucket object into (see `GST_MODEL_URI` below).

```bash
gcloud storage cp config.yml gs://BUCKET/config/config.yml
```

Reconfiguring later = reupload this object and restart the worker (config is
read once at boot). The model does **not** require a restart — it hot-reloads.

---

## 3. IAM + Workload Identity (keyless)

Two Google service accounts (GSAs), least-privileged:

```bash
# Worker: read config/model + pull the subscription
gcloud iam service-accounts create gst-worker
gcloud storage buckets add-iam-policy-binding gs://BUCKET \
  --member="serviceAccount:gst-worker@PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/storage.objectViewer
gcloud pubsub subscriptions add-iam-policy-binding gmail-watch-pull \
  --member="serviceAccount:gst-worker@PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/pubsub.subscriber

# Trainer: overwrite current.json
gcloud iam service-accounts create gst-trainer
gcloud storage buckets add-iam-policy-binding gs://BUCKET \
  --member="serviceAccount:gst-trainer@PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/storage.objectAdmin
```

Bind each GSA to the Kubernetes service account (KSA) the pods run as. The
manifests in `deploy/` use KSA names `gst-worker` and `gst-trainer`; the Suga
service should run under `gst-worker` too.

```bash
for SA in worker trainer; do
  kubectl create serviceaccount gst-$SA
  gcloud iam service-accounts add-iam-policy-binding \
    gst-$SA@PROJECT_ID.iam.gserviceaccount.com \
    --role=roles/iam.workloadIdentityUser \
    --member="serviceAccount:PROJECT_ID.svc.id.goog[default/gst-$SA]"
  kubectl annotate serviceaccount gst-$SA \
    iam.gke.io/gcp-service-account=gst-$SA@PROJECT_ID.iam.gserviceaccount.com
done
```

> ⚠️ **Confirm Suga lets you set/annotate the pod's KSA.** Workload Identity
> needs the pod to run as the annotated KSA above. If Suga manages the KSA and
> won't let you set or annotate it, fall back to a **least-privileged SA key**
> supplied as a Suga *Sensitive* env var:
> ```bash
> gcloud iam service-accounts keys create key.json \
>   --iam-account=gst-worker@PROJECT_ID.iam.gserviceaccount.com
> ```
> mount/inject it and set `GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json`.
> `@google-cloud/storage` and `@google-cloud/pubsub` both authenticate via ADC,
> so either path works with no code change. Prefer Workload Identity (no key to
> rotate or leak).

Gmail access is **independent of GCP IAM** — it uses the OAuth token below.

---

## 4. The Gmail token Secret

The CronJobs (and the worker) read the OAuth token from `GST_GMAIL_TOKEN`. Store
it as a Kubernetes Secret named `gst-gmail-token`, key `token`:

```bash
kubectl create secret generic gst-gmail-token \
  --from-file=token=secrets/gmail-token.json
```

For the Suga service, supply the same JSON as a *Sensitive* env var
`GST_GMAIL_TOKEN`.

---

## 5. Deploy the worker (Suga service)

Configure the long-running service in Suga:

- **Image:** the worker image (or build `Dockerfile.worker` from GitHub).
- **Replicas:** `1` (the cursor/deadletter volume is RWO; the Pub/Sub pull
  subscription wants a single consumer).
- **Volume:** a small (1 GiB) RWO volume mounted at `/app/data`. Config maps
  `paths.state` → `/app/data/state`; `HistoryStateStore` and the deadletter
  writer `mkdir -p` on first use.
- **Service account:** `gst-worker` (for Workload Identity).
- **Env:**

  | Var | Value |
  |-----|-------|
  | `GST_CONFIG` | `gs://BUCKET/config/config.yml` |
  | `GST_MODEL_URI` | `gs://BUCKET/models/current.json` |
  | `GST_GMAIL_TOKEN` | the OAuth token JSON (*Sensitive*) |

  Optional: `GST_MODEL_POLL_SECONDS` — model poll cadence (defaults to 30s).

- **Health check:** `GET /healthz` on port `8080`.

On boot the worker downloads config + model from the bucket, opens the Pub/Sub
subscription, and starts `GcsModelSync` (polls `current.json`'s generation →
downloads → hot-reloads). With `GST_MODEL_URI` unset it would watch a local file
instead — that's the local-dev path.

---

## 5a. Operations Web UI (optional)

The worker image bundles an embedded ops console (a React SPA + `/api` routes on
the same Fastify app). It is **opt-in**: with `GST_UI_ENABLED` unset the worker
runs exactly as above — no UI, no auth surface. Phase 1 provides a live
monitoring dashboard (health, model version, notification mode, dryRun, cursor
lag, recent activity); later phases add deadletter/ops/training control.

**Prerequisite — Google OAuth Web client.** In the GCP console create an OAuth
2.0 **Web application** client (separate from the offline Gmail token). Set the
authorized redirect URI to `https://HOST/auth/callback` (and
`http://localhost:8080/auth/callback` for `dev:web`). Note the client id/secret.

**Expose it.** Front the Suga service with an HTTPS ingress at `HOST`; the
session cookie is `Secure`, so the UI must be served over TLS.

**Add these env vars to the worker service** (in addition to §5's):

| Var | Value |
|-----|-------|
| `GST_UI_ENABLED` | `true` |
| `GST_UI_PUBLIC_URL` | `https://HOST` (origin; `/auth/callback` is derived) |
| `GST_UI_OAUTH_CLIENT_ID` | the Web client id |
| `GST_UI_OAUTH_CLIENT_SECRET` | the Web client secret (*Sensitive*) |
| `GST_UI_SESSION_SECRET` | ≥32-char random string, signs the session cookie (*Sensitive*) |
| `GST_UI_ALLOWED_EMAILS` | optional CSV; defaults to the watched account (`gmail.account`) |

Only allowlisted, Google-verified emails can sign in; every `/api` request is
re-checked. `GET /healthz` stays unauthenticated for the ingress health check.
Sign in at `https://HOST/` → redirected through Google → dashboard.

---

## 6. Apply the CronJobs

The manifests live in [`deploy/`](../deploy/). Substitute the placeholders
(image refs, `gs://BUCKET/...`, KSA names) — each file's header lists exactly
which — then:

```bash
kubectl apply -f deploy/cron-watch.yaml   # daily users.watch refresh (Pub/Sub only)
kubectl apply -f deploy/cron-train.yaml   # weekly retrain + publish
```

- **`gst-watch-renewer`** (worker image, `node dist/cli/watch.js`, `0 9 * * *`)
  re-registers the Gmail watch before its ~7-day expiry. Skip it in poll mode.
- **`gst-trainer`** (trainer image, `0 9 * * 0`) runs `make train` then
  `make publish` with `VERSION=$(date +%Y%m%d)`, overwriting `current.json`.
  `concurrencyPolicy: Forbid` keeps retrains from overlapping. `make publish`
  also uploads `eval/latest.json` for the UI's training panel.

---

## 6a. Training control from the UI (optional, Phase 4)

Lets the ops UI trigger a retrain, show run status, and display the latest eval
metrics. **Optional even when the UI is on**: if the env below is unset, the
training routes aren't registered and the UI hides the Training tab — the rest
of the UI works unchanged.

It needs the worker to create a Job from the `gst-trainer` CronJob, which means
new RBAC for the `gst-worker` KSA:

```bash
sed 's/NAMESPACE/<your-namespace>/' deploy/rbac-trainer-trigger.yaml | kubectl apply -f -
```

> ⚠️ **Confirm Suga permits this Role/RoleBinding** on the pod's KSA before
> relying on it. If it doesn't: leave the training env unset (the feature simply
> won't appear), or use the **trainer-polls-a-flag fallback** — the worker writes
> a `retrain-requested` marker to the bucket and the CronJob checks it on its
> next run (no k8s API access; slower, no on-demand status).

Add to the worker service env (in addition to §5 / §5a):

| Var | Value |
|-----|-------|
| `GST_TRAIN_CRONJOB` | `gst-trainer` (the CronJob to clone runs from) |
| `GST_K8S_NAMESPACE` | the worker's namespace |
| `GST_ARTIFACTS_BUCKET` | bucket holding `eval/latest.json` (same as the trainer) |

The worker authenticates to the k8s API in-cluster via its KSA; eval metrics are
read from the bucket via Workload Identity (the same `storage.objectViewer` the
worker already has).

---

## 7. Cloud smoke test

```bash
# Worker healthy
kubectl port-forward <worker-pod> 8080:8080 &
curl -s localhost:8080/healthz        # expect 200 + model version

# Watch registers
kubectl create job --from=cronjob/gst-watch-renewer watch-smoke
kubectl logs job/watch-smoke          # expect "Watch registered: topic=… expires=…"

# Trainer publishes; worker hot-reloads within the poll interval
kubectl create job --from=cronjob/gst-trainer train-smoke
kubectl logs -f job/train-smoke       # train → publish → new current.json
# then watch the worker log report a model reload at the new generation
```

Send yourself a test email and confirm labels are applied (set `dryRun: false`
in the bucket config only after a dry-run window you trust).

---

## 8. Ongoing operations

- **Reconfigure:** edit `config.yml`, `gcloud storage cp` it back to
  `gs://BUCKET/config/config.yml`, restart the worker (config is boot-time).
- **Promote a model out of band:** `make publish VERSION=N` (or copy a chosen
  `model-vN.json` over `current.json`). The worker hot-reloads — no restart.
- **Rotate the Gmail token:** recreate the `gst-gmail-token` Secret and update
  the worker's *Sensitive* env var; restart.
- **Inspect the deadletter queue:** `/app/data/state/deadletter.jsonl` on the
  worker volume holds messages that failed processing.
