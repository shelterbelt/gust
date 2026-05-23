# Operations Web UI — Phase 4 plan (Training control)

> Plan for **Phase 4** of [`SPEC.md`](./SPEC.md), the final phase. Status:
> **awaiting review**. Phases 1–3 shipped (`f9eaf20`, `2f38162`, `a7b4fc4`,
> `02b3794`). Tracker: [`PROGRESS.md`](./PROGRESS.md).

## Phase 4 goal

From the browser: trigger a retrain, see recent training-run status, and view
the latest eval metrics. Same opt-in + session guard.

This is the heaviest phase — it's the first time the worker touches the
Kubernetes API, and it spans Python (eval upload), infra (RBAC), TS backend
(k8s + GCS), and the SPA.

## Architecture

```
 Browser ─POST /api/training/run──► worker ─create Job from CronJob──► k8s API ──► gst-trainer Job
 Browser ─GET  /api/training/status► worker ─list Jobs (label selector)► k8s API
 Browser ─GET  /api/training/eval──► worker ─download──► gs://BUCKET/eval/latest.json
                                                              ▲
 gst-trainer Job: make train → make eval → make publish ──────┘ (publish also uploads eval)
```

- **Trigger** = create a Job from the `gst-trainer` CronJob's `jobTemplate`
  (what `kubectl create job --from=cronjob/gst-trainer` does), via
  `@kubernetes/client-node` with in-cluster config. The worker's `gst-worker`
  KSA needs new RBAC.
- **Status** = list Jobs by a label selector (`app=gmail-smart-tagging,
  component=trainer`) and map to `{name, active, succeeded, failed, startTime,
  completionTime}`.
- **Eval** = the trainer publishes `eval/latest.json` to the bucket; the worker
  downloads it via the existing `ObjectStore` (src/cloud/gcs.ts).

### ⚠️ Open item — confirm before deploy (the SPEC decision)
The `gst-worker` KSA needs a Role granting `create` on `jobs` and `get/list` on
`cronjobs`/`jobs` (`batch` API group). **Confirm Suga permits binding this
Role/RoleBinding.** If not, the documented fallback is "trainer-polls-a-flag":
the worker writes a `retrain-requested` marker to GCS and the CronJob checks it
— no k8s API access. The plan builds the RBAC path; the fallback stays in the
deploy doc.

## Dependency graph

```
T1 publish.py eval upload + cron `make eval` ─► (eval in bucket) ─► T4 eval reader ─┐
T2 RBAC manifest + deploy doc                                                       ├─► T5 training routes ─► T6 training page ─► T7 wiring + nav
T3 TrainerControl (k8s adapter) ───────────────────────────────────────────────────┘
```

## Tasks

TDD per unit; each leaves `make verify` green. The thin real adapters
(`@kubernetes/client-node`, GCS) are integration-only, like the existing
Pub/Sub/GCS clients — the testable logic sits behind narrow interfaces.

### T1 — Trainer publishes eval metrics
- `training/publish.py`: also upload `eval/v{N}.json` → `gs://BUCKET/eval/latest.json`
  when the local eval file exists (skip quietly if not). `deploy/cron-train.yaml`:
  insert `make eval VERSION=$VERSION` between `make train` and `make publish` so
  the file exists.
- **Verify:** pytest — publish uploads eval when present, skips when absent
  (fake storage client, as in the existing test).

### T2 — RBAC manifest + deploy doc
- `deploy/rbac-trainer-trigger.yaml`: `Role` (batch: `create` jobs, `get`/`list`
  jobs + cronjobs) + `RoleBinding` to the `gst-worker` KSA. Placeholders +
  header like the other manifests. `docs/deploy-suga-gcp.md`: a Phase-4 section
  (apply RBAC, the new `GST_TRAIN_*` env, the Suga-RBAC confirm-or-fallback note).
- **Verify:** YAML parses; documented. (Cluster apply is operator-side.)

### T3 — TrainerControl (k8s)
- `src/ui/training/trainerControl.ts`: narrow `TrainerControl` interface
  (`createRun(): Promise<{name}>`, `listRuns(limit): Promise<TrainingRun[]>`),
  plus a `@kubernetes/client-node` implementation (read CronJob jobTemplate →
  create Job named `gst-trainer-manual-<ts>` with the trainer labels; list Jobs
  by selector → map status). Namespace + cronjob name from config.
- **Verify:** unit-test the pure mapping (k8s Job → TrainingRun) + the
  create-spec construction with a fake BatchV1Api; the real client wiring is
  integration-only.

### T4 — Eval reader
- `src/ui/training/eval.ts`: `readEval(bucket, store?)` downloads
  `eval/latest.json` and parses `{ modelVersion, microF1, macroF1, perLabel… }`;
  missing object → `null`. Reuses `src/cloud/gcs.ts`.
- **Verify:** unit tests with a fake `ObjectStore` — parses metrics; missing → null.

### T5 — Training routes
- `src/ui/routes/training.ts` (guarded):
  - `POST /api/training/run` → refuse with **409** if a run is already active
    (check `listRuns`), else `createRun`; return `{name}`.
  - `GET /api/training/status` → `{ runs }`.
  - `GET /api/training/eval` → the metrics or `{ eval: null }`.
- **Verify:** route tests with a fake TrainerControl + eval reader — run creates
  when idle / 409 when active; status maps; eval passthrough; all guarded.

### T6 — Training page (web)
- `web/src/pages/Training.tsx`: "Retrain now" button (confirmation — a retrain
  is expensive), recent-runs table (status + timestamps, polled), latest eval
  metrics panel. Client functions + nav entry.
- **Verify:** RTL — renders runs/eval; retrain posts (after confirm); 409 shows
  an "already running" message.

### T7 — Wiring + nav
- `main.ts`: when UI enabled **and** training is configured (`GST_TRAIN_CRONJOB`
  / namespace / `GST_ARTIFACTS_BUCKET` present), construct the k8s
  TrainerControl + eval reader and register the routes. Without that config the
  routes are absent and the UI hides the Training tab (training stays optional
  even within the UI). Add the nav entry.
- **Verify:** `make verify` green with UI disabled and with UI-enabled-but-
  training-unconfigured (routes absent, no k8s import errors); end-to-end is
  operator-side (needs the cluster + RBAC).

## New dependencies
`@kubernetes/client-node` (backend). No new web deps.

## Risks
- **k8s RBAC** is the gating risk — see the open item. Build assumes it; fallback
  documented.
- **Accidental/duplicate retrains:** the 409-when-active guard + a UI
  confirmation; manual Jobs use a distinct name prefix so they're easy to spot.
- **`@kubernetes/client-node` size/typing:** kept behind `TrainerControl`; only
  `main.ts` + the adapter import it, so the rest stays testable and the dep is
  isolated.
- **Training optional within the UI:** unconfigured → no routes, no tab; keeps
  non-GKE / RBAC-restricted deployments fully functional.
```
