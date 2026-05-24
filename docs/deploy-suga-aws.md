# Deploying with Suga + AWS

How to run gmail-smart-tagging with the worker + ops HUD on **Suga** (a BYOC
control plane; here it runs the container on Suga-managed infra), with
model/config/eval artifacts in **S3** and training run **manually** from your
machine (`make train && make publish`). GCP is used only for the Gmail API
(OAuth) — no GCP infrastructure, and no cluster required. Automating the trainer
on EKS/ECS is an optional appendix (§6a).

Architecture and the decisions behind it are in
[`cloud-migration/PROGRESS.md`](./cloud-migration/PROGRESS.md) (read the
"Direction change — 2026-05-24" section; the older PLAN.md reflects the
superseded GCP design). For local / single-host Docker, see [`setup.md`](./setup.md).

```
 You (local): make train → publish (boto3) ──▶  s3://BUCKET/models/current.json ──poll(ETag)──▶  Worker + HUD
                                                 s3://BUCKET/eval/latest.json     ──read──▶        (Suga service, 1 replica)
                                                 s3://BUCKET/config/config.yml    ──read(boot)──▶
   your AWS identity (S3 write)                                                    Worker ── poll history ──▶ Gmail
                                                 scoped IAM user key (S3 read) ──▶ Worker state (cursor + deadletter)
                                                                                  ──▶ Suga-managed volume at /app/data
```

Transport is **polling** (no Pub/Sub, no watch-renewer). The worker reaches S3
with a scoped read-only IAM **access key** (Suga runs it outside any cluster of
yours, so IRSA isn't available to it); manual `make publish` writes with your
own AWS identity.

Substitute throughout:

| Placeholder | Meaning |
|-------------|---------|
| `OWNER` | your GitHub org/user (GHCR namespace) |
| `BUCKET` | S3 bucket name, e.g. `gst-artifacts` |
| `AWS_REGION` | e.g. `us-east-1` |
| `TAG` | image tag, e.g. a git SHA |
| `HOST` | the Suga service's public hostname |

---

## 0. Prerequisites

- AWS CLI authenticated; permission to create an S3 bucket + IAM users, and to
  write to the bucket (training publishes from your machine — see §6).
- A Suga account with the GitHub repo or a GHCR image available.
- OAuth completed once (locally) so you have an authorized-user token JSON — see
  [`setup.md` §5](./setup.md). The Suga worker gets this via the
  `GST_GMAIL_TOKEN` env var; local training reads `secrets/gmail-token.json`.
- A working local `make verify`.

> **Trainer = manual/local by default.** This guide retrains by running
> `make train && make publish` from your machine (§6) — no cluster, no standing
> infra. Automating it on EKS/ECS is an optional appendix (§6a); skip §6a and
> you need no Kubernetes at all.

---

## 1. Build and push the worker image to GHCR

The Suga service runs the Node **worker** image (it bundles the HUD SPA):

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u OWNER --password-stdin

make docker-build-worker
WORKER=ghcr.io/OWNER/gmail-smart-tagging-worker:TAG
docker tag gmail-smart-tagging-worker:latest "$WORKER" && docker push "$WORKER"
```

(The Python **trainer** image is only needed if you containerize/automate
training in §6a. For manual retrains you run the trainer in your local venv.)

If the GHCR worker package is private, give **Suga** registry credentials in its
PaaS UI. (The EKS `imagePullSecret` for the trainer image is covered in §6a.)

---

## 2. Create the S3 bucket and upload config

```bash
aws s3api create-bucket --bucket BUCKET --region AWS_REGION \
  --create-bucket-configuration LocationConstraint=AWS_REGION
# (us-east-1: omit --create-bucket-configuration)
aws s3api put-public-access-block --bucket BUCKET \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

Prepare a cloud `config.yml` from
[`config/config.example.yml`](../config/config.example.yml). Two changes vs. local:

- **Omit `paths.secrets`** — the OAuth token comes from `GST_GMAIL_TOKEN`.
- Set `paths.state: /app/data/state` so cursor/deadletter live on the Suga
  volume (§5). Keep `paths.model: models/current.json` (the local cache the
  worker mirrors `current.json` into).

`notification` can be omitted entirely — it defaults to polling at 60s.

```bash
aws s3 cp config.yml s3://BUCKET/config/config.yml
```

Reconfiguring later = reupload this object and restart the worker (config is
read once at boot). The model does **not** require a restart — it hot-reloads.

---

## 3. IAM

Two capabilities, each least-privileged to this one bucket. Policy documents are
in [`deploy/iam/`](../deploy/iam/) — replace `BUCKET` in each.

**Worker (Suga, access key)** — read `config/* models/* eval/*`:

```bash
aws iam create-user --user-name gst-worker
aws iam put-user-policy --user-name gst-worker \
  --policy-name gst-worker-read --policy-document file://deploy/iam/worker-policy.json
aws iam create-access-key --user-name gst-worker   # capture the key + secret
```

You'll inject the key/secret into the Suga service in §5. It's read-only on one
bucket, so a leak is low-blast-radius — but **rotate it periodically** (re-run
`create-access-key`, update the Suga env, delete the old key).

**Publishing (write `models/*` + `eval/*`)** — for manual retrains (§6) this is
just *your own* AWS identity. If your CLI user is an admin you're already done;
otherwise attach the trainer policy to your user:

```bash
aws iam put-user-policy --user-name YOUR_CLI_USER \
  --policy-name gst-publish --policy-document file://deploy/iam/trainer-policy.json
```

(If you later automate training on EKS/ECS — §6a — that policy attaches to an
IRSA role or ECS task role instead, keylessly.)

Gmail access is independent of AWS IAM — it uses the OAuth token below.

---

## 4. The Gmail token

- **Suga worker:** supply the OAuth token JSON as a *Sensitive* env var
  `GST_GMAIL_TOKEN`.
- **Local training (§6):** uses `secrets/gmail-token.json` directly (via
  `paths.secrets` in your local `config.yml`) — no extra setup.

(If you automate training on EKS — §6a — the job reads the token from a
`gst-gmail-token` Kubernetes Secret instead.)

---

## 5. Deploy the worker + HUD (Suga service)

Configure the long-running service in Suga:

- **Image:** the worker image (or build `Dockerfile.worker` from GitHub); set
  GHCR credentials in the Suga UI if the package is private.
- **Replicas:** `1` (the cursor/deadletter volume is single-writer).
- **Volume:** a small (1 GiB) Suga-managed persistent volume mounted at
  `/app/data`. Config's `paths.state` → `/app/data/state`; `HistoryStateStore`
  and the deadletter writer `mkdir -p` on first use.
- **Public URL:** note the HTTPS hostname Suga assigns — that's `HOST`.
- **Health check:** `GET /healthz` on port `8080` (unauthenticated).
- **Env:**

  | Var | Value |
  |-----|-------|
  | `GST_CONFIG` | `s3://BUCKET/config/config.yml` |
  | `GST_MODEL_URI` | `s3://BUCKET/models/current.json` |
  | `GST_EVAL_URI` | `s3://BUCKET/eval/latest.json` |
  | `AWS_ACCESS_KEY_ID` | the gst-worker key (*Sensitive*) |
  | `AWS_SECRET_ACCESS_KEY` | the gst-worker secret (*Sensitive*) |
  | `AWS_REGION` | `AWS_REGION` |
  | `GST_GMAIL_TOKEN` | the OAuth token JSON (*Sensitive*) |
  | `GST_MODEL_POLL_SECONDS` | optional; model poll cadence (default 30s) |

  Do **not** set `GST_TRAIN_CRONJOB` — the worker is outside your EKS cluster
  and can't trigger Jobs via the k8s API, so the HUD shows eval metrics
  (`GST_EVAL_URI`) but not a "Retrain now" button.

On boot the worker downloads config + model from S3, starts polling Gmail, and
starts the model sync (polls `current.json`'s ETag → downloads → hot-reloads).

### Ops HUD (Google sign-in)

The worker image bundles the ops console (React SPA + `/api` on the same Fastify
app), opt-in via `GST_UI_ENABLED`. It serves same-origin from `HOST`, so auth
stays a first-party session cookie — no CORS.

**Google OAuth Web client.** In the GCP console create an OAuth 2.0 **Web
application** client (separate from the offline Gmail token). Set the authorized
redirect URI to `https://HOST/auth/callback`. Note the client id/secret. Add:

| Var | Value |
|-----|-------|
| `GST_UI_ENABLED` | `true` |
| `GST_UI_PUBLIC_URL` | `https://HOST` (origin; `/auth/callback` derived) |
| `GST_UI_OAUTH_CLIENT_ID` | the Web client id |
| `GST_UI_OAUTH_CLIENT_SECRET` | the Web client secret (*Sensitive*) |
| `GST_UI_SESSION_SECRET` | ≥32-char random string (*Sensitive*) |
| `GST_UI_ALLOWED_EMAILS` | optional CSV; defaults to the watched account |

Only allowlisted, Google-verified emails can sign in; every `/api` request is
re-checked. Sign in at `https://HOST/`.

> **Egress:** the worker calls `googleapis.com` (Gmail + OAuth) and the S3
> endpoint. If Suga sandboxes outbound traffic, allowlist those.

---

## 6. Retrain (manual)

No cluster needed — retrain from your machine (or any box with the repo + a
local `make install`) whenever you want a fresh model. `make publish` writes to
S3 via boto3; the Suga worker polls `current.json`'s ETag and hot-reloads within
its poll interval — no restart, no redeploy.

```bash
# AWS creds that can write the bucket (your CLI identity from §3) + region
export AWS_REGION=AWS_REGION
export GST_ARTIFACTS_BUCKET=BUCKET

V=$(date +%Y%m%d)
make train VERSION="$V"      # pull → prepare → fit → tune → export (uses secrets/gmail-token.json)
make publish VERSION="$V"    # upload model-v$V.json + current.json + eval/latest.json → S3
```

`make publish` overwrites `current.json` (promotes the model) and uploads
`eval/latest.json` (the HUD's Training tab reads it). Each run also keeps a
versioned `models/model-v$V.json` in the bucket.

### 6a. Optional: automate it (EKS / ECS)

If you later want hands-off weekly retrains, the trainer image + scheduler live
in [`deploy/`](../deploy/):

- **EKS CronJob** — `deploy/cron-train.yaml` (GHCR image, IRSA → S3 write). Push
  the trainer image (§1), give the publishing policy to an IRSA role instead of
  your CLI user (§3), store the Gmail token as the `gst-gmail-token` Secret (§4),
  then `kubectl apply -f deploy/cron-train.yaml`. ⚠️ A cluster is ~$100/mo idle
  for a weekly job — see PROGRESS.md for the cost discussion.
- **ECS Scheduled Task (Fargate)** — pay-per-run; not yet scaffolded here.

`deploy/rbac-trainer-trigger.yaml` applies only if the *worker* also runs
in-cluster (see its header); on Suga it does not.

---

## 7. Smoke test

```bash
# Worker + HUD healthy (Suga public URL)
curl -s https://HOST/healthz        # expect 200 + model version

# Publish a model, then watch the worker hot-reload within the poll interval
make publish VERSION="$(date +%Y%m%d)"   # → new current.json in S3
# tail the Suga service logs: expect a "synced model from S3" reload at the new ETag
```

Send yourself a test email and confirm labels are applied (set `dryRun: false`
in the S3 config — or via the HUD's runtime toggle — only after a dry-run window
you trust).

---

## 8. Ongoing operations

- **Reconfigure:** edit `config.yml`, `aws s3 cp` it back to
  `s3://BUCKET/config/config.yml`, restart the worker (config is boot-time).
- **Promote a model out of band:** `make publish VERSION=N`. The worker
  hot-reloads — no restart.
- **Rotate the worker's AWS key:** `aws iam create-access-key`, update the Suga
  *Sensitive* env vars, then delete the old key.
- **Rotate the Gmail token:** update the worker's `GST_GMAIL_TOKEN` env var (and
  your local `secrets/gmail-token.json`); restart the worker.
- **Inspect the deadletter queue:** `/app/data/state/deadletter.jsonl` on the
  worker volume — or the HUD's Deadletter tab.
