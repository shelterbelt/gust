# Implementation Plan: gmail-smart-tagging

> Companion to [SPEC.md](./SPEC.md). The six open questions from SPEC.md are
> now resolved — see SPEC.md § Resolved Decisions for the locked-in choices.
> This plan reflects them throughout.

## Overview

Build the system in vertical slices: a thin end-to-end path with a tiny
fixture corpus first, then incrementally raise quality and operational
maturity. The Python training pipeline and the TS runtime are coupled only by
a versioned JSON model-artifact schema — defining that schema early (Phase 1)
unblocks the two languages to be developed in parallel.

## Architecture Decisions

- **Two languages, one contract.** Python (scikit-learn) trains; TS/Node
  serves. They communicate via `models/model-v{N}.json`. The artifact schema
  is the public API between the two halves and is defined before either side
  implements against it.
- **Shared OAuth credential.** A single refresh-token file at `secrets/gmail-token.json`
  (mode 0600, gitignored) is read by both Python and TS. Avoids two OAuth flows
  and two consent screens.
- **Featurization parity is the highest-risk seam.** Python and TS must
  produce *byte-identical* feature vectors for the same Gmail message JSON.
  Mitigation: a committed `tests/fixtures/messages/*.json` corpus, with
  expected feature vectors stored alongside, exercised by both `pytest` and
  `vitest`.
- **Pub/Sub pull, not push.** No public endpoint required. The runtime
  process holds a streaming pull subscription open.
  *(Switches to push: Phase 5 task list changes — fastify webhook handler,
  signature verification, public TLS endpoint required.)*
- **Additive labeling only.** The runtime can add labels but never removes
  them; user-applied labels are ground truth and predictions never overwrite
  them.

## Task List

### Phase 1: Foundation & Contract

#### Task 1: Repo scaffold
**Description:** Set up TS and Python project skeletons, Makefile, lint/test
configs. No application code.
- **Acceptance:**
  - `npm test` runs (zero tests, exits 0).
  - `pytest` runs (zero tests, exits 0).
  - `npm run typecheck`, `npm run lint`, `ruff check training/` all pass clean.
  - `.gitignore` covers `data/`, `models/*.json` (allowlist `models/example.json`), `secrets/`, `dist/`, `node_modules/`, `__pycache__/`, `.venv/`.
- **Verify:** `make verify` runs the four commands above and exits 0.
- **Files:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js`, `pyproject.toml`, `ruff.toml`, `Makefile`, `.gitignore`.
- **Scope:** M

#### Task 2: Model artifact schema
**Description:** Define the JSON schema for `models/model-v{N}.json`. Implement
read/write helpers in both languages with a round-trip test.
- **Acceptance:**
  - Schema documented in `models/README.md` (fields, types, semantics).
  - TS type `Model` in `src/model/types.ts` + `loadModel(path)` function.
  - Python `training/artifact.py` with `write_artifact(path, ...)` and
    `read_artifact(path)`.
  - Round-trip test: Python writes a minimal artifact, TS loads it and reads
    back identical values. (Same test in pytest writes-and-reads.)
- **Verify:** `npm test` + `pytest` both pass. `models/example.json` committed
  (tiny: 5 labels, ~50 vocab terms).
- **Dependencies:** T1.
- **Files:** `models/README.md`, `models/example.json`, `src/model/types.ts`, `src/model/load.ts`, `tests/model/load.test.ts`, `training/artifact.py`, `training/tests/test_artifact.py`.
- **Scope:** S

#### Task 3: Config + secrets schema
**Description:** Define runtime config (paths, Gmail account, Pub/Sub topic,
log level) loaded via zod from `config/config.yml` + env. Define
`secrets/gmail-token.json` layout shared with Python.
- **Acceptance:**
  - `src/config/load.ts` validates + returns typed config.
  - Missing/invalid config produces a single, readable error message.
  - `secrets/` is gitignored; `secrets/.gitkeep` committed.
  - `docs/setup.md` stub describing what each config field means.
- **Verify:** Unit tests for config-loader happy path + each validation
  failure.
- **Dependencies:** T1.
- **Files:** `src/config/load.ts`, `src/config/types.ts`, `tests/config/load.test.ts`, `config/config.example.yml`, `secrets/.gitkeep`, `docs/setup.md`.
- **Scope:** S

#### Checkpoint A: Foundation
- [ ] T1–T3 complete, all `make verify` green.
- [ ] Human reviews artifact schema (T2) before either training or runtime
  builds against it.

---

### Phase 2: Gmail Access

#### Task 4: Python Gmail client + OAuth
**Description:** Implement the OAuth installed-app flow (one-time CLI) that
writes `secrets/gmail-token.json`. Wrap the Gmail API with the minimal
methods needed for training: `list_messages(query, page_token)`,
`get_message(id, format='metadata'|'full')`, `list_labels()`.
- **Acceptance:**
  - `python -m training.auth` runs the OAuth flow and writes the token file.
  - `training/gmail.py` returns parsed responses (typed dicts).
  - Token refresh is handled automatically on next use.
- **Verify:** `pytest training/tests/test_gmail.py` against a mocked
  `googleapiclient` (no network).
- **Dependencies:** T3.
- **Files:** `training/auth.py`, `training/gmail.py`, `training/tests/test_gmail.py`.
- **Scope:** M

#### Task 5: TS Gmail client
**Description:** TS wrapper around `googleapis` that reads
`secrets/gmail-token.json` (written by T4). Methods needed at runtime:
`getMessage(id)`, `modifyLabels(id, addLabelIds, removeLabelIds)`,
`listLabels()`, `watch(topic)`, `stopWatch()`.
- **Acceptance:**
  - `src/gmail/client.ts` exposes the methods above with typed returns.
  - Refresh token handling matches Python: same file, same semantics, never
    written from TS (read-only on TS side).
  - `modifyLabels` always called with empty `removeLabelIds` (boundary: never
    remove labels).
- **Verify:** Unit tests against a fake `googleapis` client.
- **Dependencies:** T3, T4 (for the token file format).
- **Files:** `src/gmail/client.ts`, `src/gmail/types.ts`, `tests/gmail/client.test.ts`.
- **Scope:** S

#### Checkpoint B: Gmail access
- [ ] You can run `python -m training.auth` and the token file exists.
- [ ] TS unit tests verify the client refuses `removeLabelIds`.

---

### Phase 3: Training pipeline

> Tasks 6–10 can be done in parallel with Phase 4 (T12–T14) after T2 lands.

#### Task 6: Pull labeled data
**Description:** `training/pull_data.py` walks the mailbox, fetches all labeled
messages (skipping Gmail system labels — `INBOX`, `UNREAD`, `IMPORTANT`,
`STARRED`, `SENT`, `DRAFT`, `SPAM`, `TRASH`, `CHAT`, `CATEGORY_*`), caches
raw Gmail JSON to `data/raw/{message_id}.json`, maintains
`data/raw/index.jsonl` mapping id→labels for fast iteration. Per-label cap
defaults to 2,000 most-recent (configurable in `config/training.yml`).
- **Acceptance:**
  - CLI: `python -m training.pull_data --max-per-label 2000`.
  - Resumable: re-running skips already-cached messages.
  - Rate-limit aware: respects Gmail API quotas with exponential backoff.
- **Verify:** Pytest against a fake Gmail client returning a fixture set;
  asserts pagination, dedupe, and skip-on-resume.
- **Dependencies:** T4.
- **Files:** `training/pull_data.py`, `training/tests/test_pull_data.py`.
- **Scope:** M

#### Task 7: Featurization
**Description:** `training/prepare.py` converts cached Gmail JSON into a
TF-IDF feature matrix + label matrix. Features: subject tokens, body tokens
(text/plain preferred, html stripped + dequoted otherwise), sender domain,
sender address, `List-Id` header presence + value, `List-Unsubscribe` presence.
Filters labels with < 30 examples; emits `data/prepared/{features.npz,
labels.npz, vocab.json, label_list.json}`.
- **Acceptance:**
  - Reproducible: same input → byte-identical output.
  - A fixture run on `tests/fixtures/messages/*.json` produces a known vocab
    and feature matrix (snapshot test).
  - Featurization rules documented in `training/prepare.py` module docstring
    — this is the spec that the TS side (T13) must match.
- **Verify:** Pytest snapshot test + a test that a sample message's feature
  vector matches a hand-computed expected value.
- **Dependencies:** T6.
- **Files:** `training/prepare.py`, `training/tests/test_prepare.py`, `tests/fixtures/messages/*.json`.
- **Scope:** M

#### Task 8: Train model
**Description:** `training/train.py` fits a TF-IDF vectorizer and a one-vs-rest
`LogisticRegression(penalty='l1', solver='saga')` on the prepared data.
Outputs a pickled sklearn pipeline + per-label scores on a 10% held-out test
set written to `models/eval/v{N}.json`.
- **Acceptance:**
  - CLI: `python -m training.train --version N`.
  - Stratified train/test split with fixed seed for reproducibility.
  - Eval JSON contains: micro-F1, macro-F1, per-label P/R/F1 at threshold 0.5.
  - Completes on the fixture corpus in < 30s.
- **Verify:** Pytest on fixture corpus; asserts model has expected label set
  and the eval file is well-formed.
- **Dependencies:** T7.
- **Files:** `training/train.py`, `training/tests/test_train.py`.
- **Scope:** S

#### Task 9: Tune per-label thresholds
**Description:** `training/tune_thresholds.py` picks the F1-optimal threshold
per label on the held-out set, then disables any label whose F1-optimal
precision falls below 0.85 (the precision floor, configurable in
`config/training.yml`). Writes a `thresholds.json` sidecar.
- **Acceptance:**
  - For each label, search threshold ∈ {0.05, 0.10, ..., 0.95} and pick the
    one maximizing F1 on the held-out set.
  - Labels whose best-F1 precision < 0.85 are flagged `enabled: false`.
  - Report (stdout + log) lists enabled/disabled labels with their best F1
    and the precision at that point.
- **Verify:** Unit test with synthetic per-label score distributions where the
  optimal threshold and disable decision are computable by hand.
- **Dependencies:** T8.
- **Files:** `training/tune_thresholds.py`, `training/tests/test_tune_thresholds.py`.
- **Scope:** S

#### Task 10: Export to JSON artifact
**Description:** `training/export.py` serializes the trained sklearn pipeline +
thresholds into `models/model-v{N}.json` matching the schema from T2.
- **Acceptance:**
  - Output validates against the T2 schema.
  - Sparse weights stored as `{ label: [[featureIdx, weight], ...] }` —
    L1-induced zeros dropped.
  - Artifact size on the fixture corpus is < 100KB; on a realistic corpus
    (hundreds of labels, 50k vocab), < 30MB.
  - Round-trip test: re-running inference on a held-out batch using the
    JSON-loaded model produces predictions within 1e-6 of the sklearn model.
- **Verify:** Pytest round-trip test (sklearn predict vs JSON-loaded predict)
  + size assertion on the fixture artifact.
- **Dependencies:** T2, T9.
- **Files:** `training/export.py`, `training/tests/test_export.py`.
- **Scope:** M

#### Task 11: Makefile + eval CLI
**Description:** Wire the training pipeline into `make train`, `make
pull-data`, `make eval`. `eval.py` reads the latest `models/eval/v{N}.json`
and prints a readable report.
- **Acceptance:**
  - `make train` runs pull-data → prepare → train → tune-thresholds → export
    in order, halting on any step failure.
  - `make eval` prints micro-F1, macro-F1, and top-10 best/worst labels.
- **Verify:** End-to-end on fixture corpus completes in < 60s and emits
  `models/model-v1.json`.
- **Dependencies:** T6–T10.
- **Files:** `Makefile`, `training/eval.py`.
- **Scope:** S

#### Checkpoint C: Training pipeline
- [ ] `make train` on the fixture corpus produces `models/model-v1.json`.
- [ ] `make eval` prints a sensible report.
- [ ] Optional but recommended: run `make pull-data && make train` against
  your real mailbox to validate scale (don't promote the model yet).

---

### Phase 4: Runtime inference

> Can run in parallel with Phase 3 once T2 lands. Uses `models/example.json`
> as a stand-in until T10/T11 are done.

#### Task 12: Model loader
**Description:** TS reads the JSON artifact and builds in-memory structures
optimized for sparse dot products: vocab map (string → idx), label list,
per-label `Float64Array` of weights indexed by feature, intercepts, IDF
vector, thresholds.
- **Acceptance:**
  - `loadModel('models/example.json')` returns a typed `Model` object.
  - Rejects artifacts with mismatched schema version with a clear error.
  - Memory footprint of the loaded `example.json` < 1MB; loaded
    realistic-scale artifact < 200MB.
- **Verify:** Vitest on `example.json` + a synthetic 500-label, 50k-vocab
  artifact for the size assertion.
- **Dependencies:** T2.
- **Files:** `src/model/load.ts` (expand T2 stub), `src/model/types.ts`, `tests/model/load.test.ts`.
- **Scope:** S

#### Task 13: TS featurization (parity with Python)
**Description:** TS port of `training/prepare.py`'s per-message featurization.
Must produce identical feature vectors. Shares `tests/fixtures/messages/`
with the Python side and asserts equivalence.
- **Acceptance:**
  - For each fixture in `tests/fixtures/messages/`, the TS extractor produces
    a feature vector that matches the Python extractor's output byte-for-byte.
  - Test fixture for HTML body cleaning (a real-world-ish messy HTML email)
    produces the same cleaned text in both languages.
- **Verify:** Parity test reads the Python-emitted feature vector
  (`tests/fixtures/messages/{id}.features.json`) and asserts TS produces the
  same.
- **Dependencies:** T7, T12.
- **Files:** `src/features/extract.ts`, `src/features/text.ts`, `src/features/headers.ts`, `tests/features/parity.test.ts`.
- **Scope:** M

#### Task 14: Inference
**Description:** Sparse dot product per label, sigmoid, threshold compare.
Returns the set of labels to apply.
- **Acceptance:**
  - `predict(features, model)` returns `Array<{ labelId, score, applied }>`.
  - Single-message latency < 100ms p95 on the realistic-scale synthetic
    artifact, measured with `vitest --bench` or a microbenchmark.
  - Bit-exact agreement (within 1e-6) with the sklearn-side prediction on the
    shared fixtures.
- **Verify:** Vitest + parity test against Python predictions on fixtures.
- **Dependencies:** T12, T13.
- **Files:** `src/model/predict.ts`, `tests/model/predict.test.ts`.
- **Scope:** S

#### Checkpoint D: Runtime inference
- [ ] TS produces the same predictions as Python on the shared fixture
  corpus. **This is the most important checkpoint — featurization drift here
  silently corrupts production predictions.**
- [ ] Latency bench documented.

---

### Phase 5: Pub/Sub worker + label application

#### Task 15: Pub/Sub pull worker
**Description:** `@google-cloud/pubsub` streaming pull subscription. Validates
payloads with zod, calls into the pipeline, acks on success, nacks on
transient failure (with bounded retries), writes to a deadletter log on
permanent failure.
- **Acceptance:**
  - On each Pub/Sub message, calls `users.history.list` to find new message
    ids since the last processed `historyId`.
  - Tracks last-processed `historyId` durably (file at
    `data/state/history.json`).
  - Survives process restart without losing messages (Pub/Sub redelivers
    unacked).
- **Verify:** Unit tests with a fake Pub/Sub client; integration test using
  the Pub/Sub emulator.
- **Dependencies:** T5.
- **Files:** `src/pubsub/worker.ts`, `src/pubsub/state.ts`, `tests/pubsub/worker.test.ts`.
- **Scope:** M

#### Task 16: Apply labels in Gmail
**Description:** Given a message id and a set of predicted labels, fetch the
message, run inference, and call `modifyLabels` with only the predicted
labels that are *not already present* on the message. **Always-additive**:
the classifier runs regardless of what labels (system, filter, user, or
previously predicted) are already on the message; it never removes anything;
it never re-applies a label the message already has.
- **Acceptance:**
  - `removeLabelIds` is always empty.
  - Predicted labels are filtered against the message's current `labelIds`
    before the API call; if the diff is empty, no API call is made.
  - The classifier always runs — there is no skip-on-prior-label early-exit.
  - Writes one structured log line per message: `{ messageId, modelVersion, predicted: [{label, score}], alreadyPresent: [...], applied: [...] }`.
- **Verify:** Vitest with a fake Gmail client. Cases: (a) no prior labels,
  predicted labels applied; (b) some predicted labels already present, only
  the diff applied; (c) all predicted labels already present, no API call;
  (d) user labels present alongside predicted labels, additive behavior
  confirmed.
- **Dependencies:** T5, T14.
- **Files:** `src/pipeline/apply.ts`, `tests/pipeline/apply.test.ts`.
- **Scope:** M

#### Task 17: End-to-end pipeline glue
**Description:** Wire worker → fetch message → extract features → predict →
apply. Single `runPipeline(messageId)` function used by both the worker and
the manual `reclassify` CLI.
- **Acceptance:**
  - End-to-end integration test: fake Pub/Sub notification → fake Gmail
    `get` → predicted labels → fake Gmail `modify` called with expected
    shape.
- **Verify:** Vitest integration test.
- **Dependencies:** T12, T14, T15, T16.
- **Files:** `src/pipeline/run.ts`, `tests/pipeline/run.integration.test.ts`.
- **Scope:** S

#### Checkpoint E: End-to-end with dry-run flag
- [ ] Run the service against your real mailbox with `--dry-run` (logs would-be
  label applications without calling `modifyLabels`). Eyeball the logs for a
  day before flipping to live.
- [ ] **This is the recommended human-in-the-loop gate** before the system
  starts modifying your mailbox.

---

### Phase 6: Operations

#### Task 18: gmail:watch CLI
**Description:** CLI command that calls `users.watch()` to register the
Pub/Sub topic and prints when the watch expires (Gmail expires `watch` after
7 days; needs renewal).
- **Acceptance:**
  - `npm run gmail:watch` succeeds.
  - Output includes the expiration timestamp.
  - Idempotent: re-running refreshes rather than failing.
- **Verify:** Unit test with a fake Gmail client.
- **Dependencies:** T5.
- **Files:** `src/cli/watch.ts`.
- **Scope:** S

#### Task 19: Model hot-reload
**Description:** Watch `models/current.json` (symlink) for changes; on change,
load the new artifact, swap atomically, log the version transition. Old
in-flight predictions complete against the previous model.
- **Acceptance:**
  - `ln -sf model-v2.json models/current.json` triggers a reload within 5s.
  - A failed load (corrupt artifact) keeps the previous model loaded and logs
    the error.
- **Verify:** Vitest with a temp dir + fs watch.
- **Dependencies:** T12.
- **Files:** `src/model/hotReload.ts`, `tests/model/hotReload.test.ts`.
- **Scope:** S

#### Task 20: Health endpoint + reclassify CLI
**Description:** Fastify with `GET /healthz` returning `{ ok, modelVersion,
lastHistoryId, lastProcessedAt }`. `npm run reclassify -- <messageId>` runs
the pipeline against a specific message (useful for debugging and for
re-running after a model upgrade).
- **Acceptance:**
  - `/healthz` returns 200 with the documented fields.
  - `reclassify` writes the same log line as the live pipeline + prints
    predictions to stdout.
- **Verify:** Vitest for both.
- **Dependencies:** T17.
- **Files:** `src/server.ts` (expand from T1 stub), `src/cli/reclassify.ts`, `tests/server/healthz.test.ts`.
- **Scope:** S

#### Task 21: Setup doc
**Description:** Expand `docs/setup.md` into a working runbook: GCP project,
OAuth consent screen, Pub/Sub topic + subscription, `gmail:auth`, first
training run, `--dry-run` validation, going live.
- **Acceptance:**
  - A second person (or the user starting from scratch) can follow it end to
    end in under 30 minutes.
- **Verify:** Self-review by walking through it on a fresh checkout.
- **Dependencies:** T18, T20.
- **Files:** `docs/setup.md`.
- **Scope:** S

#### Checkpoint F: Ship
- [ ] All tasks above complete.
- [ ] You've run with `--dry-run` for at least 24h and the logs look right.
- [ ] You've flipped to live and at least one auto-applied label has held up
  without correction.

---

### Phase 7: Platform-agnostic transport (post-PLAN follow-up)

#### Task 22: Polling alternative to Pub/Sub
**Description:** Add a `notification.kind: "poll"` config branch that
swaps the Pub/Sub pull worker for a periodic `users.history.list` poller.
Goal: zero GCP infrastructure beyond the OAuth client, so the runtime can
ship on AWS, a homelab VPS, or anywhere Node runs without any GCP
operational footprint.
- **Acceptance:**
  - Config discriminated union: `notification.kind: "pubsub" | "poll"`.
    The `pubsub` branch keeps `projectId/topic/subscription` and the
    `poll` branch takes `intervalSeconds`.
  - `Poller` class mirrors the `Worker` boundaries: idempotent pipeline
    calls, durable cursor in `data/state/history.json`, PermanentError →
    deadletter + skip, transient error → log + retry next interval.
  - On first start with no prior state, the poller seeds the cursor via
    `gmail.getProfile()`.
  - `npm start` branches on `notification.kind`; `npm run gmail:watch`
    refuses to run in polling mode (Pub/Sub-only command).
  - Setup runbook covers both transports.
- **Verify:** 8 vitest tests cover seeding, empty cycles, full cycles,
  PermanentError deadlettering, transient logging, history.list failure
  not advancing the cursor, and `stop()` halting the loop.
- **Files:** `src/poll/poller.ts`, `src/config/types.ts`,
  `config/config.example.yml`, `src/main.ts`, `src/cli/watch.ts`,
  `tests/poll/poller.test.ts`, `docs/setup.md`.

#### Task 23: Docker packaging
**Description:** Single-image, dual-runtime container that ships Node 22 +
Python 3.11 so both the TS worker and the Python training pipeline run
from the same image. Persistent state (OAuth token, training cache,
runtime cursor, model artifacts) lives on host bind mounts so it survives
image rebuilds and container restarts.
- **Acceptance:**
  - `make docker-build` produces `gmail-smart-tagging:latest`.
  - `make docker-verify` runs the full TS + Python test suite inside the
    image and passes.
  - `docker compose up -d` starts the long-running worker; `docker compose
    run --rm gst <command>` invokes one-shots (training, watch,
    reclassify) against the same volumes.
  - Setup runbook covers both OAuth bootstrap paths (host-side OAuth +
    mount, or port-forwarded OAuth into a one-shot container) and AWS /
    EC2 deployment notes.
- **Verify:** `docker build` succeeds; `make docker-verify` runs 100 TS +
  95 Python tests green inside the image (Python 3.11 in the container,
  3.13 on the host — parity holds either way).
- **Files:** `Dockerfile`, `docker-compose.yml`, `.dockerignore`,
  `Makefile` (docker-* targets), `docs/setup.md`.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Featurization drift between Python and TS | High — silently degrades production predictions | Shared fixture corpus, parity test at Checkpoint D, treat featurization rules as a versioned contract |
| Cold-start: too few labels meet the ≥30-example cutoff | Med — limited initial usefulness | Lower cutoff or build a few-shot fallback; surface counts in `make eval` so the gap is visible |
| Long-tail labels with poor precision get applied anyway | High — user trust collapses fast | Precision-floor 0.85 in T9; labels failing it are disabled, not auto-applied with low confidence |
| OAuth refresh-token sharing between Python and TS gets out of sync | Med — auth breaks intermittently | Single file at `secrets/gmail-token.json`; TS reads but never writes; documented in T5 |
| Pub/Sub `watch()` expires after 7 days unnoticed | Med — mail stops flowing into the worker | Log expiration on every renewal; add a cron-style renewal in a future iteration (not in v1 scope) |
| HTML email cleaning is messy in the long tail | Low–Med — featurization quality issues | Snapshot tests on a hand-curated set of nasty real emails; iterate the cleaner separately |
| Model artifact grows past memory budget on the real corpus | Med — VPS OOM | Size assertion in T10; L1 regularization strength is tunable; can fall back to vocab capping |

## Resolved Decisions

The six open questions from SPEC.md are decided — recap:

1. **Label inclusion:** auto-discover at ≥ 30 examples + exclude Gmail system
   labels. (Affects T6, T7.)
2. **Training lookback:** per-label cap of 2,000 most-recent, configurable.
   (Affects T6.)
3. **HTML body handling:** prefer text/plain; strip + dequote html otherwise.
   (Affects T7, T13.)
4. **Already-labeled messages: always-additive.** Classifier always runs;
   only labels not already present are applied; nothing is removed.
   (Affects T16.)
5. **Pub/Sub transport: pull.** (Affects T15.)
6. **Precision floor: 0.85** for a label to be enabled. (Affects T9.)

## Parallelization Notes

After **T2** (the artifact schema) lands:
- **Phase 3 (T6–T11)** and **Phase 4 (T12–T14)** can be developed in parallel,
  each side coding against the schema with `models/example.json` as the
  stand-in.
- **T15 (Pub/Sub worker)** can be developed in parallel with both, using a
  fake pipeline function until T17.

Strictly sequential bottlenecks:
- T1 → T2 → all
- T4 → T6 (Python Gmail client is needed to pull data)
- T7 must define the featurization contract before T13 implements it in TS
- T17 needs T12+T14+T15+T16 all done
