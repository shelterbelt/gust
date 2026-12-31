# GuST: Gmail Smart Tagging

_A personal Gmail auto-tagging service. It watches a single Gmail account and
applies multi-label classification to incoming mail using a **custom-trained,
classical-ML model** — your own existing labels are the training data, and no
third-party LLM or inference API is called at runtime._

> **Year implemented: 2026** The motivation for GuST was two-fold. The primary motivation was to gain some hands-on experience in integrating machine learning into a system. The secondary motivation was to see if I could automate away some of the low-stakes organizational overhead in my day-to-day workflow.

- **Trains on your labels.** A scikit-learn TF-IDF + one-vs-rest L1 logistic
  regression model, with per-label F1-tuned thresholds, learns from the mail
  you've already filed.
- **Additive and conservative.** New mail gets labels applied additively — the
  worker never removes a label and never re-applies one already present. Labels
  whose tuned precision falls below the floor are simply not applied.
- **Runs anywhere.** Bare-metal, a single Docker host, or a cloud split — the
  worker on a PaaS (e.g. Suga) with artifacts in S3, the trainer on a general
  container host. Notifications via plain polling (default; no GCP infra) or
  Cloud Pub/Sub (opt-in, lower latency).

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
- **Cloud split (worker + HUD on a PaaS such as Suga, S3 artifacts; trainer
  retrained manually or run as its own container on a general host — not Suga):**
  [`docs/deploy-suga-aws.md`](docs/deploy-suga-aws.md).

## Operations web UI (optional)

An opt-in browser console embedded in the worker (`GST_UI_ENABLED=true`):
monitoring dashboard, deadletter inspect/retry, on-demand reclassify + watch
registration, a runtime `dryRun` toggle, and a display-only Training tab (eval
metrics, plus the trainer's run history when `GST_RUNS_URI` is set). Triggering
retrains lives in the separate **trainer service** (its own HUD), not the worker.
Google sign-in, restricted to an email allowlist. Setup in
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
deploy/         Scoped IAM policies for the S3 bucket (deploy/iam/)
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

## CI/CD

Releases are tagged `vX.Y.Z`. A push or merge to `main` deploys and publishes nothing.

The hosted service redeploys whenever the `latest` image is published, so
publishing `latest` is a deploy. `make docker-push-worker` publishes `latest`
unless `TAG` is set.
The host's build-from-GitHub option must stay off: with it on, a merge would
redeploy the service.

The `ci-ok` check type-checks and lints the TypeScript, builds the server and the
web UI, and lints the Python with ruff. It runs the TypeScript and Python test
suites, states how many tests each ran, and shows their coverage in one figure.
It builds the three container images without publishing them, then starts each
one with invented settings and no network: each must answer `/healthz` with 200.
It is red when a step fails or a job is skipped. Merging to `main` needs a pull
request with a green `ci-ok`.

### Security checks

`ci-ok` also covers the job `security`, which reports on:

- the TypeScript, Python and workflow code, read by CodeQL;
- the packages of `package-lock.json`, and the exact Python versions of
  `requirements.txt` and `requirements-dev.txt` that Python 3.11 installs;
- the three Dockerfiles and the three Compose files, and the shell scripts and
  workflows;
- on a pull request, what GitHub's dependency review knows about the packages
  that the change adds.

Secrets are checked by GitGuardian on pull requests and on pushes, and GitHub's
push protection refuses a push that holds a secret it recognises.

| When | What it compares with |
|---|---|
| Pull request | The base branch: only what the change brings counts as new. |
| Push to `main` | The commit before the push, and the baseline for CodeQL. |
| Mondays, and by hand (`security.yml`) | The baseline. All findings of `main` are listed. |

The check turns red for a new finding of high, critical or unknown severity.
For CodeQL that is a high or critical security severity, or the level error on a
rule without one. Other findings are listed only. It is also red when a scan
cannot run or be read, when an accepted finding has expired, and when
GitGuardian does not report success. A push to `main` without a pull request is
red until it has been scanned, see
[a push without a pull request](https://github.com/shelterbelt/ci-workflows#a-push-without-a-pull-request).

To accept a finding, add an entry to the list `accepted` in
`.github/security-accept.json`. The report of a red run offers the line to paste:

```json
{"id": "<rule or advisory>", "path": "<file>", "package": "<package, if one>", "reason": "<why it is acceptable>", "expires": "YYYY-MM-DD"}
```

The reason and the date are required, and after the date the check is red again.
The entry may be part of the pull request that brings the finding in. Dismissing
an alert in GitHub's Security tab does not turn the check green.

`.github/security-baseline.json` holds what was there when the scans came in.
For CodeQL it holds alert numbers only. Those findings do not turn the check
red; the summary of the weekly run lists them.

### Dependency updates

Renovate reads `renovate.json` and, once it is switched on for this repository,
looks for new versions weekly: the npm and Python packages, the base images of
the Dockerfiles and the GitHub Actions. It proposes a version after it has been
out for seven days. A security fix that GitHub raises an alert for can come at
any time, without that wait.

| Update | What happens |
|---|---|
| Patch and minor versions of npm packages | One pull request for all of them, which merges itself when `ci-ok` is green |
| Patch and minor versions of Python packages | Waits for you, one pull request for all of them |
| Major versions, and minor versions of a `0.x` package | Waits for you, one pull request each |
| A security fix for a Python package | Waits for you |
| GitHub Actions | Waits for you |
| A new version of Python itself, such as the one of the trainer image | Waits for you |
| The monthly refresh of `package-lock.json` | Waits for you |

Nothing of Python merges itself: the compile can bring in a release that is only
hours old, so look at the versions before you merge.

**A merge deploys nothing.** The service changes only when you publish an image.

A fix in an npm package that only another package needs arrives with the refresh
of `package-lock.json`, in the first days of a month, so merge that pull request
to get it. The refresh takes no version younger than seven days.

`requirements.txt` and `requirements-dev.txt` are compiled by
[uv](https://docs.astral.sh/uv/) and hold every Python package at one exact
version. Do not edit them by hand. To add a package, name it in
`requirements.in`, or in `requirements-dev.in` for a tool that only development
needs. Then run the command at the top of `requirements.txt` and after it the
one at the top of `requirements-dev.txt`, with `UV_EXCLUDE_NEWER='7 days'` set
in the shell so that nothing younger comes in.

For Python the bot raises the pins and leaves the lower limits in
`requirements.in` as they are. It offers only releases that install on Python
3.11, the version of the trainer image; when that version moves, change
`constraints` in `renovate.json` too. `numpy`, `scipy` and `scikit-learn` have
a second line for Python 3.12 and later. An update of one of them by the bot
leaves one line, the 3.11 release, which the image for local development then
installs as well.

A Python package that only another package needs stays at its version until an
update or a security fix moves it. The seven days have one limit here: such a
package that an update brings in, or has to raise, takes the newest release,
which can be younger.

### Left out

| Step | Why |
|---|---|
| Host rollout from CI | Not yet: publishing `latest` by hand rolls out the service. |
| Image publishing from CI | Not yet: images are pushed with the `make docker-push-*` targets. |
| Model training in CI | Training needs a private mailbox and credentials. |
| Minimum coverage | Coverage is reported without a required level. |

---

This repository was developed using the
[agent-skills](https://github.com/addyosmani/agent-skills) workflow scaffolding
(spec → plan → build → verify → review → ship); those skills, commands, and
agent personas live under `.agents/` and `skills/`.

---

AI Acknowledgement: I used AI tooling extensively to implement this project.

_Copyright © 2026 [Mark Johnson](https://markallenjohnson.com)_