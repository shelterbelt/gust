# Deploying with Suga + AWS

How to run gmail-smart-tagging with the worker + ops HUD on **Suga** (a BYOC
control plane; here it runs the container on Suga-managed infra) and the
**trainer** as a **CronJob in your own EKS cluster**, with model/config/eval
artifacts in **S3**. GCP is used only for the Gmail API (OAuth) — no GCP
infrastructure.

Architecture and the decisions behind it are in
[`cloud-migration/PROGRESS.md`](./cloud-migration/PROGRESS.md) (read the
"Direction change — 2026-05-24" section; the older PLAN.md reflects the
superseded GCP design). For local / single-host Docker, see [`setup.md`](./setup.md).

```
 Trainer CronJob (EKS, weekly) ──upload──▶  s3://BUCKET/models/current.json ──poll(ETag)/read──▶  Worker + HUD
   pull → train → publish (boto3)           s3://BUCKET/eval/latest.json     ──read──▶            (Suga service, 1 replica)
                                            s3://BUCKET/config/config.yml    ──read(boot)──▶
   IRSA role (S3 write)                                                       Worker ── poll history ──▶ Gmail
                                            scoped IAM user key (S3 read) ──▶ Worker state (cursor + deadletter)
                                                                              ──▶ Suga-managed volume at /app/data
```

Transport is **polling** (no Pub/Sub, no watch-renewer). The worker reaches S3
with a scoped read-only IAM **access key** (Suga runs it outside your EKS
cluster, so IRSA isn't available to it); the EKS trainer writes via **IRSA**.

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

- An EKS cluster (for the trainer CronJob) with an **IAM OIDC provider** enabled
  (`eksctl utils associate-iam-oidc-provider --cluster NAME --approve`), and
  `kubectl` pointed at it.
- AWS CLI authenticated; permission to create S3 buckets + IAM roles/users.
- A Suga account with the GitHub repo or a GHCR image available.
- OAuth completed once (locally) so you have an authorized-user token JSON — see
  [`setup.md` §5](./setup.md). In the cloud this token is supplied via the
  `GST_GMAIL_TOKEN` env var, not a mounted file.
- A working local `make verify`.

---

## 1. Build and push the images to GHCR

Two images: the Node **worker** (the long-running service — bundles the HUD SPA)
and the Python **trainer** (the EKS CronJob).

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u OWNER --password-stdin

make docker-build-worker
make docker-build-trainer

WORKER=ghcr.io/OWNER/gmail-smart-tagging-worker:TAG
TRAINER=ghcr.io/OWNER/gmail-smart-tagging-trainer:TAG

docker tag gmail-smart-tagging-worker:latest  "$WORKER"  && docker push "$WORKER"
docker tag gmail-smart-tagging-trainer:latest "$TRAINER" && docker push "$TRAINER"
```

If the GHCR packages are private: give **Suga** registry credentials in its
PaaS UI (for the worker), and create an `imagePullSecret` in EKS for the trainer
(`kubectl create secret docker-registry ghcr --docker-server=ghcr.io …` and
reference it from the CronJob's `imagePullSecrets`).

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

Two principals, each least-privileged to this one bucket. Policy documents are in
[`deploy/iam/`](../deploy/iam/) — replace `BUCKET` in each.

**Trainer (EKS, keyless via IRSA)** — write `models/*` + `eval/*`:

```bash
eksctl create iamserviceaccount \
  --cluster YOUR_CLUSTER --name gst-trainer --namespace default \
  --attach-policy-arn "$(aws iam create-policy --policy-name gst-trainer \
      --policy-document file://deploy/iam/trainer-policy.json \
      --query Policy.Arn --output text)" \
  --approve
```

This creates the `gst-trainer` ServiceAccount already annotated with the role
ARN (`eks.amazonaws.com/role-arn`) that `deploy/cron-train.yaml` references.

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

> If you later move to an enterprise Suga that deploys into your EKS cluster,
> replace this user with an IRSA role (like the trainer) and delete the key.

Gmail access is independent of AWS IAM — it uses the OAuth token below.

---

## 4. The Gmail token

The trainer (and the worker) read the OAuth token from `GST_GMAIL_TOKEN`.

- **EKS trainer:** a Kubernetes Secret named `gst-gmail-token`, key `token`:
  ```bash
  kubectl create secret generic gst-gmail-token --from-file=token=secrets/gmail-token.json
  ```
- **Suga worker:** supply the same JSON as a *Sensitive* env var `GST_GMAIL_TOKEN`.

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

## 6. Apply the trainer CronJob (EKS)

Substitute the placeholders in [`deploy/cron-train.yaml`](../deploy/cron-train.yaml)
(image ref, `BUCKET`, `AWS_REGION`; the `gst-trainer` SA was created in §3), then:

```bash
kubectl apply -f deploy/cron-train.yaml   # weekly retrain + publish
```

`gst-trainer` (`0 9 * * 0`) runs `make train` then `make publish` with
`VERSION=$(date +%Y%m%d)`, overwriting `current.json` and uploading
`eval/latest.json`. `concurrencyPolicy: Forbid` keeps retrains from overlapping.
Credentials come from IRSA; no key in the manifest.

`deploy/rbac-trainer-trigger.yaml` is **not** applied here — it only matters if
the worker runs in-cluster (see its header).

---

## 7. Smoke test

```bash
# Worker + HUD healthy (Suga public URL)
curl -s https://HOST/healthz        # expect 200 + model version

# Trainer publishes; worker hot-reloads within the poll interval
kubectl create job --from=cronjob/gst-trainer train-smoke
kubectl logs -f job/train-smoke     # train → publish → new current.json in S3
# then watch the worker log report a model reload at the new ETag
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
- **Rotate the Gmail token:** update the worker's `GST_GMAIL_TOKEN` env var and
  the EKS `gst-gmail-token` Secret; restart.
- **Inspect the deadletter queue:** `/app/data/state/deadletter.jsonl` on the
  worker volume — or the HUD's Deadletter tab.
