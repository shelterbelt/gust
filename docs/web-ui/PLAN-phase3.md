# Operations Web UI — Phase 3 plan (dryRun runtime toggle)

> Plan for **Phase 3** of [`SPEC.md`](./SPEC.md). Status: **awaiting review**.
> Phases 1–2 shipped (`f9eaf20`, `2f38162`, `a7b4fc4`). Tracker: [`PROGRESS.md`](./PROGRESS.md).

## Phase 3 goal

Flip `dryRun` from the browser at runtime, persisted so it survives a worker
restart — without editing the boot-time GCS config. Live mail processing
respects the new value within the next classification.

Why a runtime override: `cfg.dryRun` is read once at boot from GCS config; a UI
toggle can't rewrite that artifact. So we introduce a small persisted override
the pipeline reads each time.

## How dryRun flows today (the thing we're changing)

`dryRun` has a **single chokepoint**: the `classify`/`pipeline` closure in
`src/main.ts` (it passes `cfg.dryRun` to `runPipeline` and into the activity
record). The Worker and Poller don't know about `dryRun` — they just call the
pipeline. So the change is localized; no transport code is touched.

**Invariant to preserve:** with the UI disabled, behavior is identical to today
— `dryRun` is exactly `cfg.dryRun`, no override file is read or written.

## Design

- **`DryRunState`** — a tiny in-memory holder (`get()`/`set(bool)`) the pipeline
  reads each classification. Initialized to the effective value at boot.
- **`OverridesStore`** — reads/writes `<cfg.paths.state>/overrides.json`
  (`{ dryRun?: boolean }`), alongside `history.json`. At boot (UI enabled):
  effective = `override.dryRun ?? cfg.dryRun`. A PUT updates `DryRunState` and
  persists.
- **Route** `GET /api/settings` → `{ dryRun }`; `PUT /api/settings/dry-run`
  `{ dryRun }` → set + persist + return new state (guarded).
- **`/api/health`** reports `DryRunState.get()` (the effective value), not
  `cfg.dryRun`, so the dashboard reflects the live state.
- **UI** — a toggle (dashboard "Mode" card or a small Settings control) that
  PUTs and reflects the result.

## Dependency graph

```
T1 OverridesStore + DryRunState ─► T3 main.ts wiring (classify reads state; health reports it)
                                  ▲
T2 settings route ────────────────┘─► T4 UI toggle
```

## Tasks

TDD per unit; each leaves `make verify` green.

### T1 — OverridesStore + DryRunState
- `src/ui/overrides.ts`: `DryRunState` (`get`/`set`); `OverridesStore(path)`
  with `read(): Promise<{dryRun?: boolean}>` (missing/corrupt → `{}`) and
  `writeDryRun(bool)` (temp+rename, like DeadletterStore).
- **Verify:** read missing → `{}`; write then read round-trips; corrupt file →
  `{}`; `DryRunState` get/set.

### T2 — Settings route
- `src/ui/routes/settings.ts` `registerSettingsRoutes(app, deps, guard)`:
  `GET /api/settings` → `{ dryRun }`; `PUT /api/settings/dry-run` validates a
  boolean body, calls `deps.setDryRun(bool)` (updates state + persists), returns
  `{ dryRun }`. 400 on a non-boolean body.
- **Verify:** GET reflects state; PUT true/false updates + persists (fake deps);
  bad body → 400; both guarded (401 unauthed).

### T3 — main.ts wiring + health reflects runtime value
- Boot: build `DryRunState` (UI enabled → `override ?? cfg.dryRun`; disabled →
  `cfg.dryRun`). `classify` reads `dryRunState.get()` for both runPipeline and
  the activity record. `/api/health` `dryRun` ← `dryRunState.get()`. Register the
  settings route; PUT persists via `OverridesStore`.
- **Verify:** `make verify` green with UI disabled (dryRun == cfg.dryRun, no
  override I/O); with UI enabled, a PUT changes subsequent classifications and
  survives a simulated restart (override file read at boot).

### T4 — UI toggle (web)
- Dashboard "Mode" shows a toggle (Dry run ⇄ Live); clicking PUTs
  `/api/settings/dry-run` and reflects the new value; a confirmation guards the
  switch to Live (real labels will be applied).
- **Verify:** RTL — toggle posts the right body; reflects the response; the
  Live confirmation appears.

## Checkpoints
- **After T1:** override persistence reviewed (round-trip, corruption handling).
- **After T3:** the dryRun-flow change reviewed — the SPEC's "ask first" item;
  confirm UI-disabled behavior is byte-for-byte unchanged before the UI exposes
  the toggle.
- **After T4 (Phase 3 done):** demo; decide commit; plan Phase 4 (training).

## Risks
- **Changing dryRun flow** is the sensitive bit (an accidental flip to Live
  applies real labels). Mitigations: single chokepoint, UI-disabled path
  unchanged, a Live-switch confirmation in the UI, and the value defaulting to
  the conservative config value when no override exists.
- **No new dependencies.**
