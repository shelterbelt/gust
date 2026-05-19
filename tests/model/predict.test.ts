import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { extractFeatures } from "../../src/features/extract.js";
import { loadModel } from "../../src/model/load.js";
import { predict } from "../../src/model/predict.js";
import type { GmailMessage } from "../../src/gmail/types.js";

const FIXTURE_DIR = "tests/fixtures/messages";
const FIXTURE_IDS = ["m1", "m2", "m3", "m4"] as const;
const EXAMPLE_MODEL = "models/example.json";

interface PredictionSnapshot {
  modelPath: string;
  predictions: Array<{ labelId: string; score: number; applied: boolean }>;
}

function loadJSON<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

describe("predict — Python parity on fixture corpus", () => {
  for (const id of FIXTURE_IDS) {
    it(`${id}: scores match the Python snapshot within 1e-6`, async () => {
      const message = loadJSON<GmailMessage>(join(FIXTURE_DIR, `${id}.json`));
      const snapshot = loadJSON<PredictionSnapshot>(
        join(FIXTURE_DIR, `${id}.predictions.json`),
      );
      const model = await loadModel(snapshot.modelPath);

      const features = extractFeatures(message);
      const actual = predict(features, model);

      expect(actual).toHaveLength(snapshot.predictions.length);
      for (let i = 0; i < actual.length; i++) {
        const a = actual[i]!;
        const e = snapshot.predictions[i]!;
        expect(a.labelId).toBe(e.labelId);
        expect(a.applied).toBe(e.applied);
        expect(Math.abs(a.score - e.score)).toBeLessThan(1e-6);
      }
    });
  }
});

describe("predict — behavior", () => {
  it("returns one entry per label, in the model's label order", async () => {
    const model = await loadModel(EXAMPLE_MODEL);
    const out = predict({}, model);
    expect(out.map((p) => p.labelId)).toEqual(model.labels.map((l) => l.id));
  });

  it("never marks a disabled label as applied even with a strong feature match", async () => {
    const model = await loadModel(EXAMPLE_MODEL);
    // Heavily activate every feature so all labels' raw scores spike;
    // Label_WORK in example.json is enabled=false.
    const features: Record<string, number> = {};
    for (const name of model.vocab.keys()) features[name] = 5;
    const out = predict(features, model);
    const work = out.find((p) => p.labelId === "Label_WORK")!;
    expect(work.applied).toBe(false);
  });

  it("returns score=0.5 baseline (sigmoid(0)) when intercept is zero and no features hit", async () => {
    // Use a temp model with a single label, zero intercept, no weights.
    const tmpDir = mkdtempSync(join(tmpdir(), "gst-zero-"));
    const p = join(tmpDir, "model.json");
    writeFileSync(
      p,
      JSON.stringify({
        schemaVersion: 1,
        modelVersion: 1,
        createdAt: "2026-05-17T00:00:00Z",
        metadata: {
          trainingCorpusSize: 1,
          vocabSize: 1,
          labelCount: 1,
          evalMicroF1: 0,
          evalMacroF1: 0,
          precisionFloor: 0.85,
          featurizationVersion: 1,
        },
        vocab: { unused: 0 },
        idf: [1.0],
        labels: [
          {
            id: "Label_X",
            name: "X",
            enabled: true,
            threshold: 0.6,
            intercept: 0.0,
            weights: { indices: [], values: [] },
          },
        ],
      }),
    );
    try {
      const model = await loadModel(p);
      const out = predict({}, model);
      expect(out[0]!.score).toBeCloseTo(0.5, 10);
      expect(out[0]!.applied).toBe(false); // 0.5 < 0.6 threshold
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("predict — latency budget", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-bench-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSyntheticArtifact(
    vocabSize: number,
    labelCount: number,
    nonzeroPerLabel: number,
  ): string {
    const vocab: Record<string, number> = {};
    for (let i = 0; i < vocabSize; i++) vocab[`feat${i}`] = i;
    const idf: number[] = new Array(vocabSize);
    for (let i = 0; i < vocabSize; i++) idf[i] = 1 + (i % 10) * 0.1;

    const labels: unknown[] = [];
    for (let li = 0; li < labelCount; li++) {
      const step = Math.max(1, Math.floor(vocabSize / nonzeroPerLabel));
      const offset = li % step;
      const indices: number[] = new Array(nonzeroPerLabel);
      const values: number[] = new Array(nonzeroPerLabel);
      for (let k = 0; k < nonzeroPerLabel; k++) {
        indices[k] = (offset + k * step) % vocabSize;
        values[k] = 0.001 + ((li + k) % 100) / 100;
      }
      const order = indices
        .map((v, i) => [v, i] as [number, number])
        .sort((a, b) => a[0] - b[0]);
      labels.push({
        id: `Label_${li}`,
        name: `Label_${li}`,
        enabled: true,
        threshold: 0.5,
        intercept: -1.0,
        weights: {
          indices: order.map(([v]) => v),
          values: order.map(([, i]) => values[i]),
        },
      });
    }

    const artifact = {
      schemaVersion: 1,
      modelVersion: 1,
      createdAt: "2026-05-17T00:00:00Z",
      metadata: {
        trainingCorpusSize: 10000,
        vocabSize,
        labelCount,
        evalMicroF1: 0.78,
        evalMacroF1: 0.65,
        precisionFloor: 0.85,
        featurizationVersion: 1,
      },
      vocab,
      idf,
      labels,
    };
    const p = join(tmpDir, "big.json");
    writeFileSync(p, JSON.stringify(artifact));
    return p;
  }

  it("predict p95 under 100ms on a realistic-scale artifact (500 labels × 50k vocab)", async () => {
    const p = writeSyntheticArtifact(50_000, 500, 5_000);
    const model = await loadModel(p);

    // A feature payload of similar magnitude to a real email.
    const features: Record<string, number> = {};
    for (let i = 0; i < 100; i++) features[`feat${i * 47}`] = 1 + (i % 3);

    // Warm-up to let JIT optimize.
    for (let i = 0; i < 5; i++) predict(features, model);

    const timings: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      predict(features, model);
      timings.push(performance.now() - t0);
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(0.95 * (timings.length - 1))]!;
    expect(p95).toBeLessThan(100);
  }, 30_000);
});
