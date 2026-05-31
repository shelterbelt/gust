# Deploying with Suga + AWS

How to run gmail-smart-tagging's **worker + ops HUD** on **Suga** (a BYOC
control plane; here it runs containers on Suga-managed infra), reading
model/config/eval artifacts from **S3** (§5). New models are produced by the
trainer, which is deployed **separately** — either retrained **manually** from
any machine with the repo (`make train && make publish`, §6) or run as its own
**trainer service** container on a general host (§5b). The worker and trainer
share only the S3 bucket: the trainer publishes `current.json` + `eval/latest.json`,
the worker polls and hot-reloads. GCP is used only for the Gmail API (OAuth) —
no GCP infrastructure, and no cluster required.

> **Why not the trainer on Suga too?** It was prototyped there, but Suga's model
> suits steady long-running web services (like the worker) better than the
> trainer's bursty, occasionally CPU/memory-heavy `fit`/`tune` runs. Run the
> trainer where a batch-ish workload fits — a homelab box, an EC2 instance, ECS,
> or just your laptop on demand — or skip the service entirely and retrain
> manually (§6). See [`trainer-service/SPEC.md`](./trainer-service/SPEC.md).

Architecture and the decisions behind it are in
[`cloud-migration/PROGRESS.md`](./cloud-migration/PROGRESS.md) (read the
"Direction change — 2026-05-24" section; the older PLAN.md reflects the
superseded GCP design). For local / single-host Docker, see [`setup.md`](./setup.md).

```
 Trainer (general host or laptop) ─ publish (boto3) ─▶ s3://BUCKET/models/current.json ─poll(ETag)─▶ Worker + HUD
   §5b service HUD: trigger / schedule           s3://BUCKET/eval/latest.json    ──read──▶          (Suga service, 1 replica)
   or you, local: make train && make publish     s3://BUCKET/config/config.yml   ──read(boot)──▶
                                                                                  Worker ── poll history ──▶ Gmail
   trainer write key (S3 write) ─▶                worker read key (S3 read) ──▶   Worker state (cursor + deadletter)
   trainer → Gmail (pull-data)                                                   ──▶ Suga volume at /app/data
```

Transport is **polling** (no Pub/Sub, no watch-renewer). Each side reaches S3
with its own scoped IAM **access key** — the worker read-only, the publisher
(trainer service or your CLI identity) write to `models/* + eval/*`. The Suga
worker runs outside any cluster, so IRSA isn't available; it uses an access key
injected as Suga env. Whoever publishes overwrites `current.json`; the worker
hot-reloads on the ETag change.

Substitute throughout:

| Placeholder | Meaning |
|-------------|---------|
| `OWNER` | your GitHub org/user (GHCR namespace) |
| `BUCKET` | S3 bucket name, e.g. `gst-artifacts` |
| `AWS_REGION` | e.g. `us-east-1` |
| `TAG` | image tag, e.g. a git SHA |
| `HOST` | the worker service's public hostname |
| `TRAINER_HOST` | the trainer service's public hostname (§5b) |

---

## 0. Prerequisites

- AWS CLI authenticated; permission to create an S3 bucket + IAM users, and to
  write to the bucket (training publishes from your machine — see §6).
- A Suga account with the GitHub repo or a GHCR image available.
- OAuth completed once (locally) so you have an authorized-user token JSON — see
  [`setup.md` §5](./setup.md). The Suga worker gets this via the
  `GST_GMAIL_TOKEN` env var; local training reads `secrets/gmail-token.json`.
- A working local `make verify`.

> **Two ways to retrain.** Retrain **manually** from your machine (`make train
> && make publish`, §6) — the simplest path, and the recommended default — or
> run the **trainer service** (§5b): a container with its own HUD that triggers
> runs and can self-schedule them, deployed on a general container host (not
> Suga — see the note above). No cluster either way. If you only ever retrain
> manually, skip §5b.

---

## 1. Build and push the worker image to GHCR

The Suga service runs the Node **worker** image (it bundles the HUD SPA):

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u OWNER --password-stdin

make docker-build-worker
WORKER=ghcr.io/OWNER/gmail-smart-tagging-worker:TAG
docker tag gmail-smart-tagging-worker:latest "$WORKER" && docker push "$WORKER"
```

If you'll run the trainer service (§5b), build + push its image too:

```bash
make docker-push-trainer GHCR_OWNER=OWNER TAG=TAG   # buildx amd64 → GHCR
```

(For manual retrains only, you don't need the trainer image — run the pipeline
in your local venv, §6.)

If the GHCR packages are private, give **Suga** registry credentials in its
PaaS UI.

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

**Publishing (write `models/*` + `eval/*`)** — who holds this depends on how you
retrain:

- **Trainer service (§5b):** a dedicated `gst-trainer` IAM user + write access
  key (or an instance/task role), injected as the service's env. Set up there.
- **Manual retrains (§6):** just *your own* AWS identity. If your CLI user is an
  admin you're already done; otherwise attach the trainer policy to your user:

  ```bash
  aws iam put-user-policy --user-name YOUR_CLI_USER \
    --policy-name gst-publish --policy-document file://deploy/iam/trainer-policy.json
  ```

Gmail access is independent of AWS IAM — it uses the OAuth token below.

---

## 4. The Gmail token

- **Suga worker:** supply the OAuth token JSON as a *Sensitive* env var
  `GST_GMAIL_TOKEN`.
- **Trainer service (§5b):** same — `GST_GMAIL_TOKEN` as a *Sensitive* env var
  (used by `pull-data`).
- **Local training (§6):** uses `secrets/gmail-token.json` directly (via
  `paths.secrets` in your local `config.yml`) — no extra setup.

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
  | `GST_RUNS_URI` | optional; `s3://BUCKET/runs/history.jsonl` — show trainer run logs |
  | `AWS_ACCESS_KEY_ID` | the gst-worker key (*Sensitive*) |
  | `AWS_SECRET_ACCESS_KEY` | the gst-worker secret (*Sensitive*) |
  | `AWS_REGION` | `AWS_REGION` |
  | `GST_GMAIL_TOKEN` | the OAuth token JSON (*Sensitive*) |
  | `GST_MODEL_POLL_SECONDS` | optional; model poll cadence (default 30s) |

  The worker's Training tab shows eval metrics (`GST_EVAL_URI`) and, when
  `GST_RUNS_URI` is set, the trainer's recent run history + logs (read-only,
  written on completion). Triggering retrains lives in the separate **trainer
  service** (§5b), not the worker.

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

## 5b. Deploy the Trainer service (optional)

A second, independent service: the **trainer HUD + API** (the
`gmail-smart-tagging-trainer` image). From its HUD you trigger any pipeline step,
the full `train`, `eval`, `publish`/promote, or one-click `train+publish`, and
watch runs live; it can also self-schedule retrains. It shares nothing with the
worker except the S3 bucket — it **writes** `models/current.json` +
`eval/latest.json`, which the worker polls and hot-reloads. Skip this section if
you only retrain manually (§6).

> **Run this off Suga.** Unlike the worker, deploy the trainer on a **general
> container host** — a homelab box, an EC2 instance (a `t4g.small`+ is plenty),
> ECS, or any PaaS that's comfortable with a bursty CPU/memory workload. Suga's
> model favors steady long-running services, not the trainer's occasional heavy
> `fit`/`tune` runs. The steps below are host-agnostic — wherever you run a
> container, supply the env vars and a persistent directory for run state.

- **Image:** the trainer image (or build `Dockerfile.trainer` from GitHub).
- **Replicas:** `1` (single-writer run state).
- **Resources:** size for the `fit`/`tune` peak — the container is idle most of
  the time but needs the headroom (CPU + memory) to train. It stays running to
  serve the HUD.
- **Volume:** a small persistent volume / host directory mounted at `/app/runs`
  (run history + full per-run logs, last 20 runs), pointed to by
  `GST_TRAINER_DATA_DIR`.
- **Health check:** `GET /healthz` on port `8080` (unauthenticated).
- **Public URL:** put it behind HTTPS (a reverse proxy / load balancer with TLS)
  and note the hostname → `TRAINER_HOST`. The Google sign-in below needs a
  stable HTTPS origin.

**IAM — the trainer needs S3 *write*.** Give it a scoped access key
(`deploy/iam/trainer-policy.json`, write `models/* eval/*`), injected as the
container's env via your host's secret mechanism (or, on EC2/ECS, an instance
role / task role instead of a static key). This is the publishing identity that,
for manual retrains, would otherwise be your own CLI user (§3).

```bash
aws iam create-user --user-name gst-trainer
aws iam put-user-policy --user-name gst-trainer \
  --policy-name gst-trainer-write --policy-document file://deploy/iam/trainer-policy.json
aws iam create-access-key --user-name gst-trainer   # capture key + secret
```

**Google sign-in:** the HUD shells out to `make`, so it's locked behind the same
Google-OAuth allowlist as the worker. **Reuse the worker's Web client** — just
add `https://TRAINER_HOST/auth/callback` as a second authorized redirect URI.

> ⚠️ The allowlist is **fail-closed**: an empty `GST_TRAINER_UI_ALLOWED_EMAILS`
> denies everyone. You **must** set it (unlike the worker, which defaults to the
> watched account).

**Env:**

| Var | Value |
|-----|-------|
| `GST_TRAINER_UI_AUTH` | optional; `oauth` (default) or `none` for a loopback-only local HUD |
| `GST_TRAINER_UI_PUBLIC_URL` | `https://TRAINER_HOST` (origin; `/auth/callback` derived) |
| `GST_TRAINER_UI_OAUTH_CLIENT_ID` | the Web client id (may reuse the worker's) |
| `GST_TRAINER_UI_OAUTH_CLIENT_SECRET` | the Web client secret (*Sensitive*) |
| `GST_TRAINER_UI_SESSION_SECRET` | ≥32-char random string (*Sensitive*); optional when auth=none |
| `GST_TRAINER_UI_ALLOWED_EMAILS` | **required** CSV allowlist (fail-closed) |
| `GST_GMAIL_TOKEN` | OAuth token JSON for `pull-data` (*Sensitive*) |
| `AWS_ACCESS_KEY_ID` / `_SECRET` | the gst-trainer write key (*Sensitive*) |
| `AWS_REGION` | `AWS_REGION` |
| `GST_ARTIFACTS_BUCKET` | `BUCKET` (publish target; also receives `runs/` history → the worker's Training tab) |
| `GST_TRAINER_DATA_DIR` | `/app/runs` (local run-history fallback when no bucket is set) |
| `GST_TRAINER_SCHEDULE` | optional cron (e.g. `0 3 * * 0`); unset = manual-only |

Sign in at `https://TRAINER_HOST/`. With `GST_TRAINER_SCHEDULE` set, a scheduled
tick runs `train+publish` unless a run is already active (then it's skipped +
logged).

> **Egress:** the trainer calls `googleapis.com` (Gmail pull + OAuth) and the S3
> endpoint. If your host sandboxes outbound traffic, allowlist those.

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
`eval/latest.json` (the worker HUD's Training tab + the trainer HUD read it).
Each run also keeps a versioned `models/model-v$V.json` in the bucket.

> For hands-off retrains, run the **trainer service** (§5b) and set
> `GST_TRAINER_SCHEDULE` instead of running this by hand. (The earlier EKS/ECS
> CronJob path is gone — a cluster cost ~$100/mo idle for a weekly job; the
> always-on trainer service replaces it.)

---

## 7. Smoke test

```bash
# Worker + HUD healthy (Suga public URL)
curl -s https://HOST/healthz            # expect 200 + model version

# Trainer service healthy (if deployed, §5b)
curl -s https://TRAINER_HOST/healthz    # expect 200; /api/runs → 401 (auth)

# Publish a model, then watch the worker hot-reload within the poll interval.
# Either click train+publish in the trainer HUD, or run it manually:
make publish VERSION="$(date +%Y%m%d)"   # → new current.json in S3
# tail the worker's Suga logs: expect a "synced model from S3" reload at the new ETag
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
- **Rotate the Gmail token:** update the worker's (and trainer's, §5b)
  `GST_GMAIL_TOKEN` env var (and your local `secrets/gmail-token.json`); restart.
- **Inspect the deadletter queue:** `/app/data/state/deadletter.jsonl` on the
  worker volume — or the HUD's Deadletter tab.
- **Retrain:** trainer HUD (§5b) — trigger a run, or set `GST_TRAINER_SCHEDULE`
  for hands-off retrains — or `make train && make publish` locally (§6).
- **Rotate the trainer's AWS write key:** `aws iam create-access-key` for
  `gst-trainer`, update its env on the trainer host, delete the old key.
