# Model artifact format

The training pipeline (Python, scikit-learn) emits a JSON artifact at
`models/model-v{N}.json` that the runtime (TypeScript) loads at startup and
on hot-reload. This file is the **contract** between the two languages —
changes to its shape require coordinated edits to both
[`training/artifact.py`](../training/artifact.py) and
[`src/model/load.ts`](../src/model/load.ts).

A canonical small example is committed at [`example.json`](./example.json).
It is loaded by tests in both languages and round-tripped through
read/write to verify schema parity.

## Top-level shape

```jsonc
{
  "schemaVersion": 1,        // bump when the format changes incompatibly
  "modelVersion": 1,         // monotonically increasing, set by the trainer
  "createdAt": "2026-05-17T00:00:00Z",  // ISO 8601, UTC

  "metadata": { ... },       // see below
  "vocab":    { "the": 0, "unsubscribe": 1, ... },  // string → int
  "idf":      [3.2, 5.1, ...],                      // length = vocabSize
  "labels":   [ ... ]                               // per-label decision data
}
```

## `metadata`

Informational fields describing the training run. Loaders may surface these
in `/healthz` and logs but should not depend on them for inference.

| Field                  | Type    | Meaning                                                          |
|------------------------|---------|------------------------------------------------------------------|
| `trainingCorpusSize`   | int     | Total labeled messages used to train.                            |
| `vocabSize`            | int     | `len(vocab)` — duplicated for convenience.                       |
| `labelCount`           | int     | `len(labels)` — duplicated for convenience.                      |
| `evalMicroF1`          | float   | Micro-F1 on the held-out test split.                             |
| `evalMacroF1`          | float   | Macro-F1 on the held-out test split.                             |
| `precisionFloor`       | float   | Precision below which a label is disabled. Default `0.85`.        |
| `featurizationVersion` | int     | Bumped when feature-extraction logic changes; loaders verify it. |

## `vocab` and `idf`

`vocab` is a string → int map assigning each feature a stable integer index
in `[0, vocabSize)`. Indices are dense — every integer from 0 to
`vocabSize - 1` appears exactly once as a value. `idf` is a parallel array
of IDF weights at each index.

Features include text tokens *and* categorical features (sender domain,
list-id presence, etc.); the trainer prefixes feature names by family
(e.g. `tok:`, `dom:`) before assigning indices. Loaders do not interpret
prefixes — they treat the vocab as a flat string keyspace.

## `labels`

An ordered array; each entry is one of the trained binary classifiers.

```jsonc
{
  "id":        "Label_NEWSLETTER",  // Gmail label ID (passed to modifyLabels)
  "name":      "Newsletter",        // human-readable name (for logs/UI)
  "enabled":   true,                // false → never apply, even if score is high
  "threshold": 0.42,                // sigmoid score must equal or exceed this
  "intercept": -1.5,                // bias term added to dot product
  "weights": {
    "indices": [0, 42, 117],        // ascending feature indices into vocab
    "values":  [0.23, -0.11, 0.04]  // parallel weight values
  }
}
```

`weights` is stored as parallel index/value arrays so loaders can lift them
into typed arrays for fast sparse dot products. L1-induced zero weights are
dropped at export time (T10) so the on-disk representation is sparse.

A label with `enabled: false` (precision below floor) is still loaded so that
its scores can be logged for debugging, but `predict()` (T14) must never
include it in `applied`.

## Versioning

Loaders MUST verify `schemaVersion` exactly matches the version they support
and refuse to load otherwise — a corrupt or future-version artifact must fail
fast with a clear error, not silently mispredict. `modelVersion` is
informational and may take any value.
