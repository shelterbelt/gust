# Follow-up: store human label names in the model artifact

**Type:** enhancement / tech-debt
**Area:** training pipeline (Python), model artifact schema
**Priority:** low–medium (runtime workaround already shipped)

## Problem

Model artifacts store each Gmail label's **id** as its `name`, e.g.:

```json
{ "id": "Label_111", "name": "Label_111" }
```

So the model is not self-describing: anything that displays a label
(`labelName` in the web console, logs, CLI output) shows the opaque id
("Label_111", "Label_12323432342") instead of the human name ("Work",
"Receipts"). System labels happen to read OK ("CATEGORY_PROMOTIONS"), but
user-created labels do not.

## Root cause

`training/export.py:85-97` sets `name=label_id` with a standing TODO:

```python
labels.append(
    LabelEntry(
        id=label_id,
        # No display-name lookup yet; runtime uses id verbatim. The
        # name can be enriched later by feeding pull_data.py's
        # list_labels() output through prepare/export.
        name=label_id,
        ...
    )
)
```

The exporter only has the label **ids** (`label_list` from the training
pickle); it never receives the id→name mapping that Gmail provides.

## Current workaround (shipped)

The worker resolves names at request time from Gmail's `users.labels.list`:
`/api/labels` (`src/ui/routes/labels.ts`, wired in `src/main.ts`) and the
Reviewed Mail detail drawer map ids → names, falling back to the id. See commit
`e4e8279`.

This fixes the console, but every consumer must re-resolve against Gmail, the
mapping is "current" rather than "as trained", and non-UI consumers (logs, the
`reclassify` CLI) still print ids. Making the artifact self-describing removes
that burden.

## Proposed fix

Thread the id→name map from data-pull time into the exporter (matches the TODO):

1. **Capture at pull time.** `training/gmail.py:95 list_labels()` already returns
   raw Gmail label dicts (`{id, name, type}`). In `training/pull_data.py`, persist
   an id→name map (e.g. `data/labels.json`, or include it in the prepared
   dataset/manifest) alongside the pulled data.
2. **Carry it to export.** Either (a) include `label_names: dict[str, str]` in the
   training pickle written by `train.py`, or (b) have `export.py` read the
   persisted `labels.json` directly (add a `--labels` arg defaulting to
   `data/labels.json`).
3. **Use it in `export.py`.** Replace `name=label_id` with
   `name=label_names.get(label_id, label_id)` (fall back to the id so a missing
   entry degrades to today's behavior — no hard failure).

No artifact **schema** change is needed (`LabelEntry.name` already exists); only
its *content* improves. The TS loader (`src/model/load.ts`) and `Label.name`
already consume it.

## Acceptance criteria

- [ ] A freshly exported model has real display names in `labels[].name` for
      user labels (verify: `jq '.labels[] | select(.id|startswith("Label_")) | {id,name}' models/current.json` shows names, not ids).
- [ ] Missing/renamed labels fall back to the id (no crash on export).
- [ ] A trainer unit test covers the mapping + fallback.
- [ ] After retrain + `make publish`, the console shows names sourced from the
      model (the worker's Gmail fallback becomes belt-and-suspenders, not load-bearing).

## Notes / alternatives

- **Export-time Gmail call** (instead of persisting at pull time): simpler to
  wire but couples the otherwise-offline exporter to Gmail auth/network. The
  pull-time capture keeps `export.py` offline and deterministic — preferred.
- **Keep the runtime resolver regardless.** It still usefully handles labels
  renamed *after* training and is the only name source for models exported before
  this change. Leave it in place.
- Rollout requires a retrain + republish to take effect; existing deployed models
  keep showing ids until then (mitigated by the runtime resolver).

## Pointers

- `training/export.py:85-97` — the `name=label_id` site + TODO
- `training/gmail.py:95` — `list_labels()` (source of names)
- `training/pull_data.py` — where labels are already fetched at pull time
- `src/ui/routes/labels.ts`, `src/main.ts` — the shipped runtime workaround
- `src/model/types.ts` (`Label.name`), `src/model/load.ts` — TS consumers
