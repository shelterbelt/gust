/**
 * Sparse TF-IDF + logistic-regression inference against a loaded Model.
 *
 * Mirrors training/export.py's predict_with_artifact byte-for-byte
 * (within float-precision noise). The parity test compares per-fixture
 * scores against the Python predictions snapshot at
 * tests/fixtures/messages/*.predictions.json with atol=1e-6.
 */

import type { Model } from "./types.js";

export interface LabelPrediction {
  readonly labelId: string;
  readonly score: number;
  readonly applied: boolean;
}

export function predict(
  features: Readonly<Record<string, number>>,
  model: Model,
): LabelPrediction[] {
  const vocabSize = model.metadata.vocabSize;
  const tfidf = new Float64Array(vocabSize);

  // 1. Build the count vector from features that exist in the model's vocab.
  //    Features absent from vocab are silently dropped (unknown words at
  //    inference time).
  for (const [name, count] of Object.entries(features)) {
    const idx = model.vocab.get(name);
    if (idx !== undefined) {
      tfidf[idx] = count;
    }
  }

  // 2. Apply IDF.
  const idf = model.idf;
  for (let i = 0; i < vocabSize; i++) {
    tfidf[i] = tfidf[i]! * idf[i]!;
  }

  // 3. L2-normalize. Zero-norm vectors stay zeroed (mirrors sklearn +
  //    Python reference).
  let normSq = 0;
  for (let i = 0; i < vocabSize; i++) {
    const v = tfidf[i]!;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vocabSize; i++) {
      tfidf[i] = tfidf[i]! * inv;
    }
  }

  // 4. Per-label sparse dot product, sigmoid, threshold.
  const results: LabelPrediction[] = new Array(model.labels.length);
  for (let li = 0; li < model.labels.length; li++) {
    const label = model.labels[li]!;
    const indices = label.weights.indices;
    const values = label.weights.values;
    let dot = label.intercept;
    for (let k = 0; k < indices.length; k++) {
      dot += values[k]! * tfidf[indices[k]!]!;
    }
    const score = 1 / (1 + Math.exp(-dot));
    results[li] = {
      labelId: label.id,
      score,
      applied: label.enabled && score >= label.threshold,
    };
  }
  return results;
}
