# gmail-smart-tagging

A personal Gmail auto-tagging service. It watches a single Gmail account and
applies multi-label classification to incoming mail using a **custom-trained,
classical-ML model** — your own existing labels are the training data, and no
third-party LLM or inference API is called at runtime.

- **Trains on your labels.** A scikit-learn TF-IDF + one-vs-rest L1 logistic
  regression model, with per-label F1-tuned thresholds, learns from the mail
  you've already filed.
- **Additive and conservative.** New mail gets labels applied additively — the
  worker never removes a label and never re-applies one already present. Labels
  whose tuned precision falls below the floor are simply not applied.
- **Runs anywhere.** Bare-metal, a single Docker host, or a Suga + AWS split.
  Notifications via plain polling (default; no GCP infra) or Cloud Pub/Sub
  (opt-in, lower latency).

## How it works

```
 Trainer (Python, batch)                      Worker (TypeScript, long-running)
 ───────────────────────                      ─────────────────────────────────
 pull labeled mail ─► featurize ─► fit ─►      new mail ─► featurize ─► predict ─►
 tune thresholds ─► export model-v{N}.json     apply labels additively ─► Gmail
                          │                            ▲
                          └──── model artifact (JSON) ─┘
```

The model is a portable, diffable **JSON artifact** — the only thing shared
between the Python trainer and the TS worker. Promote a new model by pointing
`models/current.json` at it; the worker hot-reloads without a restart.

## Quick start

See **[`docs/setup.md`](docs/setup.md)** — `git clone` to "the worker is labeling
my mail" in under 30 minutes (Google Cloud / OAuth setup, training, the dry-run
gate, and going live). In brief:

```bash
make install                 # node + python deps
cp config/config.example.yml config/config.yml   # then edit
.venv/bin/python -m training.auth                 # OAuth → secrets/gmail-token.json
make train VERSION=1         # pull → prepare → fit → tune → export
ln -sfn model-v1.json models/current.json
npm start                    # worker (dryRun: true until you trust it)
```

## Deployment

- **Single host (bare-metal / Docker / AWS):** [`docs/setup.md`](docs/setup.md).
- **Suga + AWS (worker + HUD and trainer + HUD as two Suga services, S3 artifacts):**
  [`docs/deploy-suga-aws.md`](docs/deploy-suga-aws.md).

## Operations web UI (optional)

An opt-in browser console embedded in the worker (`GST_UI_ENABLED=true`):
monitoring dashboard, deadletter inspect/retry, on-demand reclassify + watch
registration, a runtime `dryRun` toggle, and (when the worker runs in-cluster)
training control. Google sign-in, restricted to an email allowlist. Setup in
[`docs/setup.md`](docs/setup.md) ("Operations web UI"); production specifics in
[`docs/deploy-suga-aws.md`](docs/deploy-suga-aws.md) §5.

## Commands

```bash
make verify            # typecheck + lint + tests (TS + Python)
make train VERSION=N   # full pipeline: pull → prepare → fit → tune → export
make eval VERSION=N    # micro/macro F1 + per-label report
npm start              # run the worker
npm run gmail:watch    # register/refresh the Gmail watch (Pub/Sub mode)
npm run reclassify -- <messageId>   # re-run the pipeline on one message
npm run build:web      # build the ops UI SPA → web/dist
npm run dev:web        # Vite dev server for the UI (proxies /api → :8080)
```

Docker equivalents (`make docker-build`, `docker-up`, `docker-train`, …) are in
[`docs/setup.md`](docs/setup.md).

## Project structure

```
src/            TypeScript worker — Gmail client, feature extraction, inference,
                Pub/Sub + polling transports, pipeline, /healthz, and the ops UI
                backend (src/ui/)
training/       Python training pipeline (pull → prepare → train → tune → export
                → publish) + tests
web/            React + Vite ops-UI SPA
models/         Exported model artifacts (model-v{N}.json); example.json fixture
config/         config.example.yml (copy to config.yml)
deploy/         EKS trainer CronJob + RBAC + IAM policies (deploy/iam/)
docs/           setup.md, deploy-suga-aws.md, cloud-migration/, web-ui/
SPEC.md         System specification
```

## Configuration

`config/config.yml` (copied from `config/config.example.yml`) sets the watched
account, notification transport, paths, and `dryRun`. Cloud and UI behavior is
opt-in via environment variables (`GST_CONFIG`, `GST_MODEL_URI`,
`GST_GMAIL_TOKEN`, `GST_UI_*`, `GST_TRAIN_*`, …) — all documented in
`config.example.yml` and the deploy guide. With none set, the service runs on
local paths.

---

This repository was developed using the
[agent-skills](https://github.com/addyosmani/agent-skills) workflow scaffolding
(spec → plan → build → verify → review → ship); those skills, commands, and
agent personas live under `.agents/` and `skills/`.
