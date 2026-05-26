# Setup runbook

End-to-end: `git clone` to "the worker is labeling my mail" in under 30 minutes.

Steps 1–4 are one-time Google Cloud / OAuth setup. Steps 5–8 install + train.
Step 9 is the **dry-run gate** — leave it running for a day before going live.

> **Pub/Sub vs polling.** This service supports two notification transports:
>
> - **Pub/Sub** (`notification.kind: pubsub` — default): Gmail publishes to a
>   Cloud Pub/Sub topic and the worker holds a streaming pull subscription.
>   Latency is a few seconds. Requires a small amount of GCP infrastructure
>   beyond the OAuth client (steps 3c–3e below).
> - **Polling** (`notification.kind: poll`): the worker calls
>   `users.history.list` on a timer. **No GCP infrastructure beyond the
>   OAuth client.** Latency = your poll interval (default 60s). Best fit for
>   AWS / homelab deployments where you'd rather not adopt GCP for a single
>   service.
>
> If you pick polling, **skip steps 3c–3e and step 8 entirely** — they are
> Pub/Sub-only. Everything else is identical.

---

## 1. Prerequisites

- Node ≥ 20 and npm
- Python ≥ 3.11
- A Google account with the Gmail you want classified
- A Google Cloud project (free tier covers personal use). Pick or create one
  at https://console.cloud.google.com/

```bash
node --version    # → v20.x or newer
python3 --version # → Python 3.11 or newer
```

## 2. Clone and install

```bash
git clone <this-repo>
cd gmail-smart-tagging
make install      # npm install + python venv + pip install
make verify       # confirms typecheck + lint + tests are green
```

## 3. Google Cloud setup

In your GCP project's web console:

**a) Enable the Gmail API.**
APIs & Services → Library → search "Gmail API" → Enable.

**b) Create an OAuth client.**
APIs & Services → Credentials → Create Credentials → OAuth client ID.

- Application type: Desktop app.
- Download the JSON.
- Save it locally as `secrets/gmail-oauth-client.json` (gitignored).
- On the OAuth consent screen, add your Gmail address as a test user — until
  the app is "published" only test users can grant it scopes.

> **Polling users — skip to step 4.** Steps 3c–3e set up Pub/Sub; polling
> mode doesn't need them.

**c) Create a Pub/Sub topic Gmail will publish notifications to.**
Pub/Sub → Topics → Create Topic. Name it (e.g. `gmail-watch`). Note the full
resource name shown:
`projects/<your-project-id>/topics/gmail-watch`.

**d) Grant Gmail permission to publish to that topic.**
On the topic's page → Permissions → Add Principal:

- New principals: `gmail-api-push@system.gserviceaccount.com`
- Role: Pub/Sub Publisher

This is the service account Gmail uses to push notifications to your topic.

**e) Create a pull subscription on that topic.**
Pub/Sub → Subscriptions → Create Subscription.

- Subscription ID (e.g. `gmail-watch-pull`)
- Topic: the one you just made
- Delivery type: **Pull**
- Ack deadline: 60s (default is fine)
- Message retention: 7 days (default)

You now have everything Google needs: an OAuth client + a Pub/Sub
publisher (Gmail) → topic → puller (this worker).

## 4. Configure

```bash
cp config/config.example.yml config/config.yml
```

Edit `config/config.yml`:

| Field                          | Value                                                |
|--------------------------------|------------------------------------------------------|
| `gmail.account`                | the Gmail address you'll watch                       |
| `notification.kind`            | `pubsub` or `poll` — see the note at the top         |
| `notification.projectId`       | (Pub/Sub) your GCP project ID                        |
| `notification.topic`           | (Pub/Sub) the topic ID (e.g. `gmail-watch`)          |
| `notification.subscription`    | (Pub/Sub) the subscription ID                        |
| `notification.intervalSeconds` | (poll) how often to call history.list, e.g. `60`     |
| `paths.model`                  | leave as `models/current.json` — set in step 7       |
| `paths.secrets`                | leave as `secrets/gmail-token.json` — set in step 5  |
| `logging.level`                | `info` for normal operation, `debug` to troubleshoot |
| `dryRun`                       | **leave `true`** for now; step 10 flips this         |

For polling, the `notification` block looks like:

```yaml
notification:
  kind: poll
  intervalSeconds: 60
```

## 5. OAuth — write `secrets/gmail-token.json`

```bash
.venv/bin/python -m training.auth
```

This opens a browser, asks you to grant the app permission to read and
modify your Gmail labels, and writes `secrets/gmail-token.json` (mode 0600)
with the refresh token both the Python trainer and the TS runtime share.

## 6. Initial training run

```bash
make pull-data          # walks every non-system label, caches data/raw/{id}.json
make prepare            # featurize → data/prepared/
make fit VERSION=1      # train OvR L1 LR → models/sklearn-v1.pkl
make tune VERSION=1     # pick per-label F1-optimal thresholds
make export VERSION=1   # → models/model-v1.json
make eval VERSION=1     # readable report (micro/macro F1, top/bottom labels)
```

Inspect `make eval VERSION=1` output. Reasonable signs:

- Hundreds of user labels found.
- Most labels above the 30-example cutoff get respectable F1 (> 0.5).
- A handful of labels disabled because the threshold tuner couldn't hit
  precision ≥ 0.85 — that's *expected* behavior, not a bug. Those labels
  simply won't be applied automatically.

If micro-F1 is < 0.5, the training data is probably too thin or the
labels are too overlapping. Easier to adjust `--min-examples` or skim
the labels.yml exclude list than to rerun blindly.

## 7. Promote the model

The runtime loads `models/current.json`. Point it at the version you want
to serve via a symlink so promoting v2 later is a one-line atomic swap:

```bash
ln -sfn model-v1.json models/current.json
```

## 8. Register the Gmail watch (Pub/Sub only — skip for polling)

> Polling mode doesn't need a watch; it discovers new mail by calling
> `users.history.list` on its own timer. Skip to step 9.

```bash
npm run gmail:watch
```

This calls `users.watch` on the Pub/Sub topic from your config. Output:

```
Watch registered: topic=projects/<id>/topics/gmail-watch
                  historyId=12345
                  expires=2026-05-24T12:34:56.000Z
```

Gmail expires the watch every **7 days**. Re-run this command on a cron
(daily is safe) to refresh it. The command is idempotent.

## 9. Dry-run validation

`config/config.yml` should still have `dryRun: true` from step 4. Start the
service:

```bash
npm start
```

Send yourself a few emails to the watched account. Within ~10 seconds of
delivery you should see structured log lines like:

```json
{"level":"info","messageId":"abc","modelVersion":1,"dryRun":true,
 "predictions":[{"labelId":"Label_NEWSLETTER","score":0.81,"applied":true}, ...],
 "proposed":["Label_NEWSLETTER"], "alreadyPresent":[], "applied":[],
 "msg":"applied predictions"}
```

**Read these for at least a day before going live.** Look for:

- Labels that consistently get the *wrong* prediction → either retrain
  with more data, exclude the label, or accept that this label isn't
  a good fit for ML.
- Labels you wish were applied but aren't → check their precision in
  `make eval`; they may have been disabled at the floor.

Also test:

```bash
npm run reclassify -- <messageId>        # one-shot re-run on a specific message
curl http://localhost:8080/healthz       # liveness + cursor + model version
```

## 10. Going live

Once you trust the dry-run output:

```yaml
# config/config.yml
dryRun: false
```

Restart `npm start`. New mail now actually gets labels applied
**additively** — the runtime never removes a label and never re-applies
one already present, per the SPEC boundaries.

## Ongoing operations

**Refresh the Gmail watch** every few days (Pub/Sub mode only — polling
doesn't need this):

```bash
0 9 * * * cd /path/to/gmail-smart-tagging && npm run gmail:watch
```

**Retrain on a schedule.** When you've corrected predictions enough that
your inbox has new ground truth, bump the version and retrain:

```bash
make train VERSION=2      # pull → prepare → fit → tune → export
ln -sfn model-v2.json models/current.json   # atomic promotion
```

The running worker picks up the new model via the hot-reloader within a
few seconds — no restart needed.

**Debug a specific prediction:**

```bash
npm run reclassify -- <messageId> --dry-run
```

The pipeline runs the same featurization + prediction it would in
production and prints `proposed`, `alreadyPresent`, and `applied` plus
the full predictions in the log.

## Running with Docker

The repo ships a `Dockerfile` + `docker-compose.yml` that package both the TS
worker and the Python training pipeline into a single image (~1 GB; Node 22
+ Python 3.11 + scientific stack). Best for AWS EC2 / Fargate, a homelab box
running Docker, or any host where you'd rather not install Node and Python
locally.

> **Deploying with Suga + AWS?** The combined image is for local dev and
> single-host runs. The cloud topology uses two slimmer images
> (`Dockerfile.worker`, `Dockerfile.trainer`) plus an EKS trainer CronJob and
> an S3 bucket for config/model/eval. See [`deploy-suga-aws.md`](./deploy-suga-aws.md).

### Build

```bash
make docker-build       # → image gmail-smart-tagging:latest
make docker-verify      # runs the full TS + Python test suite inside the image
```

### OAuth bootstrap

Two paths. Pick one.

**A. Run OAuth on the host, mount the token (recommended).**
Do step 5 of this runbook on your host machine (`make install` + `.venv/bin/python -m training.auth`).
The token lands at `secrets/gmail-token.json`, which the compose file bind-mounts
into the container. Skip step 5 inside the container entirely.

**B. Port-forward the OAuth flow into the container.**
If the host can't run the trainer (no Python, etc.):

```bash
docker run --rm -it -p 8080:8080 \
  -v ./secrets:/app/secrets \
  gmail-smart-tagging:latest .venv/bin/python -m training.auth
```

Click the localhost link the flow prints — the callback hits 8080 on the
host, which forwards to the container, which writes the token.

### Credentials via env (`GST_GMAIL_TOKEN`)

Instead of giving the container a token *file*, you can supply the token
*inline* through the `GST_GMAIL_TOKEN` env var. When set, it takes precedence
over `paths.secrets` for both the TS worker and the Python trainer, so you can
drop the read-write `./secrets` bind-mount entirely — a better fit for secret
managers (AWS Secrets Manager / SSM, ECS task secrets, Docker/K8s secrets).

You still mint the token once via the OAuth bootstrap above (that step reads
the downloaded `gmail-oauth-client.json`). Then hand its contents to the
runtime as an env var:

```bash
export GST_GMAIL_TOKEN="$(cat secrets/gmail-token.json)"
```

In `docker-compose.yml`, pass it through and remove the `./secrets` volume:

```yaml
services:
  gst:
    environment:
      GST_CONFIG: /app/config/config.yml
      GST_GMAIL_TOKEN: ${GST_GMAIL_TOKEN}   # from your shell or an .env file
    # volumes:
    #   - ./secrets:/app/secrets   # no longer needed
```

With env-supplied credentials, `paths.secrets` in `config.yml` is optional —
omit it. One behavioral note: token refresh is **in-memory only** in this mode
(there's no file to write back to). That's safe — the long-lived
`refresh_token` is what's persisted in the env var and it doesn't rotate on
refresh; only the short-lived access token does, and re-deriving it is free.

### Train

```bash
make docker-train VERSION=1   # pull → prepare → fit → tune → export
```

The compose `gst` service is `--rm` for one-shots, so a training container
spins up, runs the Make target end-to-end, and exits. The model artifact
lands in `./models/` on the host because `models/` is bind-mounted.

Then promote on the host (the worker hot-reloads via the bind mount):

```bash
ln -sfn model-v1.json models/current.json
```

### Run the worker

```bash
make docker-up          # detached
make docker-logs        # follow
curl http://localhost:8080/healthz
make docker-down
```

`config/config.yml` is bind-mounted read-only — edit it on the host and
restart with `make docker-down && make docker-up` to apply.

### Operations

Same commands as bare-metal, prefixed with `docker compose run --rm gst`:

```bash
docker compose run --rm gst npm run gmail:watch              # Pub/Sub mode only
docker compose run --rm gst npm run reclassify -- <id>       # debug one message
docker compose run --rm gst make eval VERSION=1              # report metrics
```

Schedule retraining + watch renewal with **host cron**, not anything inside
the container. Example on Linux:

```cron
0 9 * * 0  cd /opt/gmail-smart-tagging && make docker-train VERSION=$(date +\%s) && ln -sfn model-$(date +\%s).json models/current.json
0 9 * * *  cd /opt/gmail-smart-tagging && docker compose run --rm gst npm run gmail:watch
```

### AWS / EC2 deployment notes

- A `t4g.small` (ARM, 2 vCPU, 2 GiB) is comfortably overpowered for a
  one-user inbox. `t4g.micro` works for polling mode.
- Mount `/opt/gmail-smart-tagging/{secrets,data,models}` from EBS so they
  survive instance replacement.
- Use the polling transport (`notification.kind: poll`) to avoid the
  EC2-only-uses-GCP awkwardness; the worker holds no inbound port besides
  `/healthz`.
- Build the image in CI (GitHub Actions / CodeBuild) and pull on the host
  rather than `make docker-build` on the box if you want the EC2 instance
  to stay small.

ECS Fargate works too — point the service at an EFS volume for
`secrets/`, `data/`, and `models/`, and run a separate scheduled task for
`make train`.

## Operations web UI (optional)

The worker ships an **opt-in** browser console for monitoring and operating the
service — health + recent activity, a searchable **Reviewed Mail** history of
every assessed message (with per-label scores vs thresholds and a Gmail-search
picker to assess any message on demand), the deadletter queue
(inspect/retry/discard), on-demand reclassify + watch registration, and a
runtime `dryRun` toggle. Assessment history is stored durably on the state
volume (`<state>/assessments.db`, retained 90 days — set
`GST_ASSESSMENT_RETENTION_DAYS`) so it survives restarts. The
console adapts to the worker's notification mode: the Gmail watch control appears
only in Pub/Sub mode and is hidden under polling (there is no watch to register).
It's
embedded in the worker process (served on the same `:8080`) and adds nothing
unless you turn it on: with `GST_UI_ENABLED` unset, the worker behaves exactly as
described above.

> Production deploys (public URL, Suga + AWS) are covered in
> [`deploy-suga-aws.md`](./deploy-suga-aws.md) §5. This section is the local /
> single-host path.

### Prerequisite — a Google OAuth **Web** client

Sign-in is Google OAuth, separate from the Gmail API token from step 5. In the
GCP console: APIs & Services → Credentials → Create Credentials → OAuth client ID
→ **Web application**. Add the redirect URI for wherever you'll reach the UI:

- Local / Docker: `http://localhost:8080/auth/callback`

Note the client id + secret.

### Enable it (bare-metal)

```bash
npm run build:web        # build the SPA → web/dist (the worker serves it)

export GST_UI_ENABLED=true
export GST_UI_PUBLIC_URL=http://localhost:8080         # origin; /auth/callback derived
export GST_UI_OAUTH_CLIENT_ID=...                       # the Web client id
export GST_UI_OAUTH_CLIENT_SECRET=...                   # the Web client secret
export GST_UI_SESSION_SECRET=$(openssl rand -hex 32)    # ≥32 chars; signs the cookie
# Optional: who may sign in (CSV). Defaults to gmail.account from config.
# export GST_UI_ALLOWED_EMAILS=you@example.com

npm start                # then open http://localhost:8080/ and sign in with Google
```

Only allowlisted, Google-verified accounts can sign in; every `/api` request is
re-checked. `/healthz` stays unauthenticated.

### Dev workflow

Run the SPA against the worker with hot reload:

```bash
npm start          # terminal 1: the worker (with the GST_UI_* env above)
npm run dev:web    # terminal 2: Vite dev server on :5173, proxies /api + /auth → :8080
```

Open the Vite URL; edits to `web/` reload instantly. For the OAuth redirect to
work in dev, also register `http://localhost:5173/auth/callback`, or just sign in
through `:8080` and let the dev server share the cookie.

### With Docker

The combined image already builds `web/dist`, so the UI just needs the env vars.
Uncomment the `GST_UI_*` block in `docker-compose.yml` (or pass them via an
`.env` file), then `make docker-up`.

### Training control

The "Retrain now" button + run status are **in-cluster only** (the worker creates
a Job from the trainer CronJob via the k8s API), configured via `GST_TRAIN_*`.
Eval metrics display independently from an `s3://`/object URI (`GST_EVAL_URI`) —
so the Suga worker shows metrics without the trigger. See
[`deploy-suga-aws.md`](./deploy-suga-aws.md). Unconfigured, the Training tab
shows "not enabled"; everything else works.

## Troubleshooting

| Symptom                                                  | Likely cause + fix                                                                                       |
|---|---|
| `Run python -m training.auth to create it`               | OAuth token missing; step 5.                                                                              |
| `Watch registered` but no notifications arriving         | `gmail-api-push@system.gserviceaccount.com` missing Publisher role on the topic; redo step 3 (d).         |
| `permanent` entries piling up in `data/state/deadletter.jsonl` | Inspect them — usually a malformed Pub/Sub payload or a Gmail 404 for a deleted message. Safe to drain.   |
| `schemaVersion ... not supported`                        | A different version of this repo wrote the artifact; rebuild it with `make train`.                       |
| `make eval` shows half the labels disabled               | Precision floor too high for the label's data. Lower in `config/training.yml` *only if* you accept noise. |
| (Docker) fs.watch not picking up `current.json` swap     | Linux containers receive inotify; macOS Docker Desktop sometimes doesn't propagate across the VM boundary. Run `make docker-down && make docker-up` to force a reload. |
| (Docker) Permission denied writing `secrets/` or `data/` | Host directory ownership mismatch. `chown -R $(id -u):$(id -g) secrets data models` on the host, or rebuild with a matching `USER` in the Dockerfile. |
| (UI) worker fails to boot with `GST_UI_ENABLED=true` | The config is incomplete — the error names the missing `GST_UI_*` var. Or `web/dist` is missing on a bare-metal run: `npm run build:web` first. |
| (UI) sign-in returns 403 | The Google account isn't on the allowlist. It defaults to `gmail.account`; widen with `GST_UI_ALLOWED_EMAILS`. |
| (UI) Google "redirect_uri_mismatch" | The redirect URI isn't registered on the OAuth **Web** client. Add `${GST_UI_PUBLIC_URL}/auth/callback` (e.g. `http://localhost:8080/auth/callback`). |
