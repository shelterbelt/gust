# Spec: gmail-smart-tagging

## Objective

Build a personal Gmail auto-tagging service that watches a single Gmail account
and applies multi-label classification to incoming mail using a custom-trained,
classical-ML model. The system uses the user's existing Gmail labels as training
data and runs entirely on self-hosted infrastructure — no third-party LLM or
inference API is called at runtime.

**Primary user:** the repository owner (single-account, personal use).

**Why custom ML (not an LLM):** the problem is bounded (one user's inbox, a
fixed label taxonomy), training data is already available (every email already
labeled by the user), and the user wants a learning opportunity to build and
operate a real classifier rather than wrap a foundation model. A sparse linear
model is a deliberate fit for the constraints: hundreds of labels, modest
hardware (laptop CPU / homelab VPS), no GPU.

**Success looks like:** new mail arrives in Gmail, within a few seconds it has
the labels a sparse-linear-model-over-TF-IDF would assign, with per-label
F1-tuned thresholds keeping precision honest. The user can retrain on a single
CLI command after correcting predictions.

## Tech Stack

**Runtime (inference, Gmail integration, Pub/Sub worker):**
- Node.js ≥ 20, TypeScript (strict)
- `googleapis` for Gmail + Pub/Sub
- `@google-cloud/pubsub` for the pull subscription
- `fastify` for any HTTP surface (health endpoint, manual reclassify trigger)
- `pino` for structured logging
- `zod` for config + Pub/Sub payload validation
- `vitest` for tests

**Training (offline, batch):**
- Python ≥ 3.11
- `scikit-learn` (TF-IDF vectorizer, `LogisticRegression` one-vs-rest with L1)
- `numpy`, `scipy.sparse`
- `google-api-python-client` for pulling training mail
- `pytest` for training-code tests

**Model artifact:** versioned JSON (vocabulary, IDF vector, per-label sparse
weight vectors, intercepts, thresholds, metadata). Portable, diffable, no
binary dependency between languages.

## Commands

```
# Runtime (TS/Node)
npm run dev               → fastify + Pub/Sub worker with watch mode
npm run build             → tsc to dist/
npm run start             → node dist/server.js (production)
npm test                  → vitest run
npm run test:watch        → vitest watch
npm run lint              → eslint . --max-warnings 0
npm run typecheck         → tsc --noEmit

# CLI (TS-side operational commands)
npm run gmail:auth        → one-time OAuth flow, writes refresh token
npm run gmail:watch       → register/refresh users.watch() for Pub/Sub
npm run model:status      → print loaded model metadata (version, labels, F1)
npm run reclassify -- <messageId>  → re-run prediction on a specific message

# Training (Python)
make train                → end-to-end: pull mail → featurize → train → tune → export
make pull-data            → pull labeled messages from Gmail into data/raw/
make eval                 → evaluate latest model against held-out test set
```

## Project Structure

```
gmail-smart-tagging/
├── SPEC.md                      → this document
├── README.md                    → setup, operation, troubleshooting
├── package.json
├── tsconfig.json
├── Makefile                     → orchestrates Python training pipeline
├── pyproject.toml               → training dependencies
├── src/                         → TypeScript runtime
│   ├── server.ts                → entrypoint: fastify + Pub/Sub worker
│   ├── config/                  → config loading + validation (zod)
│   ├── gmail/                   → Gmail client, OAuth, label application
│   ├── pubsub/                  → pull subscription worker
│   ├── features/                → feature extraction (text, headers, sender)
│   ├── model/                   → artifact loader, sparse inference
│   ├── pipeline/                → ingest → features → predict → apply
│   ├── cli/                     → npm-run scripts
│   └── lib/                     → small shared utilities
├── training/                    → Python training pipeline
│   ├── pull_data.py             → fetch labeled messages from Gmail
│   ├── prepare.py               → text/header featurization for training
│   ├── train.py                 → TF-IDF + OvR L1 logistic regression
│   ├── tune_thresholds.py       → per-label F1-optimal thresholds
│   └── export.py                → serialize sklearn model → JSON artifact
├── models/                      → exported artifacts (model-vN.json)
│   └── README.md                → format documentation
├── data/                        → training data cache (gitignored)
├── tests/                       → vitest tests (mirrors src/ layout)
├── training/tests/              → pytest tests for the training pipeline
└── docs/
    └── setup.md                 → GCP project, OAuth, Pub/Sub topic setup
```

`data/`, `models/*.json` (except a tiny `models/example.json`), and any OAuth
credentials are gitignored.

## Code Style

**TypeScript:** strict mode, no `any`, explicit return types on exported
functions, named exports only. Errors are typed (`Result<T, E>` pattern or
discriminated unions), not thrown across module boundaries.

```ts
// src/pipeline/classify.ts
import { extractFeatures } from "../features/extract.js";
import { predictLabels } from "../model/predict.js";
import type { GmailMessage, LabelDecision } from "../lib/types.js";
import type { Model } from "../model/types.js";

export function classify(
  message: GmailMessage,
  model: Model,
): readonly LabelDecision[] {
  const features = extractFeatures(message);
  const scores = predictLabels(features, model);
  return scores.filter((s) => s.score >= model.thresholds[s.label]);
}
```

**Python (training):** type hints on public functions, `ruff` for lint+format,
no notebooks committed. Training scripts are CLI entrypoints with `argparse` so
they can be composed in the Makefile and tested individually.

## Testing Strategy

**TypeScript runtime — vitest:**
- Unit tests for feature extraction, model loading, threshold application,
  Gmail label-diffing logic.
- Integration tests for the Pub/Sub → predict → label pipeline against a
  fake Gmail client and a fixture model artifact.
- A committed `models/example.json` (tiny, 5 labels, ~50-word vocab) is the
  fixture; tests do not pull real data and do not call real Gmail.

**Python training — pytest:**
- Unit tests for featurization (header parsing, body cleaning), threshold
  selection, and artifact serialization round-trip (sklearn model → JSON →
  TS-loadable structure).
- End-to-end training run is exercised against a fixture corpus (committed,
  ~100 synthetic messages, 5 labels) — must complete in < 30s in CI.

**Coverage target:** 80% line coverage on `src/` and `training/`, with feature
extraction and inference at 100%. Coverage is not the goal — meaningful tests
on the inference path are.

**Manual verification before each model promotion:**
1. `make eval` reports micro-F1, macro-F1, and per-label P/R on the test set.
2. Spot-check 20 recent messages with `npm run reclassify -- <id>` and confirm
   predicted labels look right.
3. Diff applied-labels log for the first 24h after promotion.

## Boundaries

**Always:**
- Validate every Pub/Sub payload with zod before processing.
- Log every label application (message id, labels added, model version,
  per-label scores) to a structured log.
- Treat the user's manual labels as ground truth: never remove a label the user
  added, only add labels the user did not.
- Cache OAuth refresh tokens in a file mode `0600`, outside the repo.
- Version every model artifact (`model-v{N}.json` + `current` symlink). Keep
  the previous two versions for rollback.

**Ask first:**
- Adding a new feature family to the extractor (changes the artifact format).
- Changing the model algorithm (e.g., LR → linear SVM → embedding-based).
- Modifying the label-inclusion policy (minimum examples cutoff, exclude
  patterns).
- Adding any runtime dependency on an external inference API.
- Changing thresholds outside the F1-tuning pipeline.

**Never:**
- Send message content, subjects, or headers to any external service
  (third-party LLM, hosted classifier, analytics).
- Commit training data, OAuth tokens, refresh tokens, or real model artifacts.
- Train on or predict labels the user has explicitly excluded.
- Modify or delete existing Gmail labels.
- Re-apply a label that is already present on a message (additive-only:
  predictions filter out labels the message already carries before calling
  the Gmail API).

## Success Criteria

**Functional (must hold before declaring v1 done):**
- New mail arriving in the watched account is labeled within 10s p95 of
  receipt (measured from Gmail `historyId` advance to label-applied log line).
- The classifier predicts multi-label output: 0, 1, or many labels per message,
  driven by per-label thresholds.
- A single CLI command (`make train`) pulls fresh labeled mail, retrains,
  tunes thresholds, and exports a new model artifact ready to load.
- The runtime hot-reloads a new model artifact without restarting (or restarts
  cleanly in < 5s).

**Quality (initial targets, to be revisited after first real training run):**
- Micro-F1 ≥ 0.75 on a held-out 10% test split of labeled mail.
- Per-label precision ≥ 0.85 for any label the system actually applies — i.e.,
  the threshold tuner should refuse to enable a label whose F1-optimal
  precision falls below 0.85 (better to skip than mislabel).
- Inference RSS ≤ 200MB steady-state on the VPS.
- A single message classifies in ≤ 100ms p95 on a modest VPS (2 vCPU).

**Operational:**
- One-page setup doc that takes a fresh user from `git clone` to
  "service is labeling mail" in under 30 minutes.
- A failure in the Pub/Sub worker does not lose messages: unacked messages
  redeliver from Pub/Sub on restart.

## Resolved Decisions

These were the spec's six open questions; all are now decided.

1. **Label inclusion policy:** auto-discover all labels with ≥ 30 labeled
   examples. Gmail system labels (`INBOX`, `UNREAD`, `IMPORTANT`, `STARRED`,
   `SENT`, `DRAFT`, `SPAM`, `TRASH`, `CHAT`, `CATEGORY_*`) are excluded by
   default. `config/labels.yml` can additionally exclude noisy or private
   labels.

2. **Training-data lookback window:** pull all labeled mail, capped at the
   2,000 most-recent examples per label. Cap is configurable in
   `config/training.yml`.

3. **HTML body handling:** prefer the `text/plain` MIME part if present;
   otherwise extract visible text from `text/html` (strip tags, collapse
   whitespace, drop quoted-reply blocks via heuristic). A richer cleaner is
   a possible later iteration but not required for v1.

4. **Already-labeled messages — always-additive.** The classifier always
   runs on incoming mail regardless of what labels are already present. It
   applies only the labels not already on the message and never removes
   anything. This fits the multi-label norm: a message with one user-applied
   label can still receive additional predicted labels the user would have
   wanted.

5. **Notification transport:** **Pub/Sub pull subscription** (default) OR
   **polling** (`users.history.list` on a timer). Both are now supported via
   the `notification.kind` config discriminator (T22). Polling avoids any
   GCP infrastructure beyond the OAuth client; trade-off is latency tied to
   the poll interval. Pub/Sub push is still not supported — no public HTTPS
   endpoint is required either way.

6. **Threshold conservatism:** a label is enabled only if its F1-optimal
   threshold delivers **precision ≥ 0.85** on the held-out test set; labels
   below that floor are disabled and not applied. The floor is configurable
   in `config/training.yml`.
