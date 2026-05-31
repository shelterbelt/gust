import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadModel } from "../../src/model/load.js";

const EXAMPLE_PATH = "models/example.json";

describe("loadModel", () => {
  it("loads the committed example artifact", async () => {
    const model = await loadModel(EXAMPLE_PATH);

    expect(model.schemaVersion).toBe(1);
    expect(model.modelVersion).toBe(1);
    expect(model.metadata.vocabSize).toBe(50);
    expect(model.metadata.labelCount).toBe(5);
    expect(model.metadata.precisionFloor).toBeCloseTo(0.85);
  });

  it("exposes vocab as a string → number map matching the file", async () => {
    const model = await loadModel(EXAMPLE_PATH);

    expect(model.vocab.size).toBe(50);
    expect(model.vocab.get("tok:newsletter")).toBe(0);
    expect(model.vocab.get("hdr:list-unsubscribe")).toBe(49);
    expect(model.vocab.get("not-a-real-token")).toBeUndefined();
  });

  it("exposes idf as a Float64Array of vocab length", async () => {
    const model = await loadModel(EXAMPLE_PATH);

    expect(model.idf).toBeInstanceOf(Float64Array);
    expect(model.idf.length).toBe(50);
    expect(model.idf[0]).toBeCloseTo(3.21);
  });

  it("exposes labels with intercept, threshold, enabled, and sparse weights", async () => {
    const model = await loadModel(EXAMPLE_PATH);

    expect(model.labels).toHaveLength(5);

    const newsletter = model.labels.find((l) => l.id === "Label_NEWSLETTER");
    expect(newsletter).toBeDefined();
    expect(newsletter!.name).toBe("Newsletter");
    expect(newsletter!.enabled).toBe(true);
    expect(newsletter!.threshold).toBeCloseTo(0.42);
    expect(newsletter!.intercept).toBeCloseTo(-1.82);
    expect(newsletter!.weights.indices).toBeInstanceOf(Int32Array);
    expect(newsletter!.weights.values).toBeInstanceOf(Float64Array);
    expect(newsletter!.weights.indices.length).toBe(newsletter!.weights.values.length);
    expect(newsletter!.weights.indices[0]).toBe(0);
    expect(newsletter!.weights.values[0]).toBeCloseTo(1.45);
  });

  it("preserves the disabled flag for labels below the precision floor", async () => {
    const model = await loadModel(EXAMPLE_PATH);

    const work = model.labels.find((l) => l.id === "Label_WORK");
    expect(work?.enabled).toBe(false);
  });

  describe("validation", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "gst-model-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeArtifact(contents: unknown): string {
      const p = join(tmpDir, "model.json");
      writeFileSync(p, JSON.stringify(contents));
      return p;
    }

    it("rejects an unsupported schemaVersion", async () => {
      const p = writeArtifact({ schemaVersion: 999, modelVersion: 1 });
      await expect(loadModel(p)).rejects.toThrow(/schemaVersion/);
    });

    it("rejects an artifact where idf length disagrees with vocab size", async () => {
      const p = writeArtifact({
        schemaVersion: 1,
        modelVersion: 1,
        createdAt: "2026-05-17T00:00:00Z",
        metadata: {
          trainingCorpusSize: 1,
          vocabSize: 2,
          labelCount: 0,
          evalMicroF1: 0,
          evalMacroF1: 0,
          precisionFloor: 0.85,
          featurizationVersion: 1,
        },
        vocab: { a: 0, b: 1 },
        idf: [1.0],
        labels: [],
      });
      await expect(loadModel(p)).rejects.toThrow(/idf/);
    });

    it("rejects an artifact where label weights have mismatched index/value lengths", async () => {
      const p = writeArtifact({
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
        vocab: { a: 0 },
        idf: [1.0],
        labels: [
          {
            id: "Label_X",
            name: "X",
            enabled: true,
            threshold: 0.5,
            intercept: 0,
            weights: { indices: [0, 1], values: [0.1] },
          },
        ],
      });
      await expect(loadModel(p)).rejects.toThrow(/weights/);
    });
  });

  describe("realistic-scale loading", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "gst-scale-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    /** Generate a synthetic artifact with the documented realistic scale:
     *  500 labels, 50k vocab, ~10% nonzero weights per label. */
    function writeSyntheticArtifact(
      vocabSize: number,
      labelCount: number,
      nonzeroPerLabel: number,
    ): string {
      const vocab: Record<string, number> = {};
      for (let i = 0; i < vocabSize; i++) {
        vocab[`feat${i}`] = i;
      }
      const idf: number[] = new Array(vocabSize);
      for (let i = 0; i < vocabSize; i++) idf[i] = 1 + (i % 10) * 0.1;

      const labels: unknown[] = [];
      for (let li = 0; li < labelCount; li++) {
        // Deterministic spread of non-zero indices across the vocab.
        const indices: number[] = new Array(nonzeroPerLabel);
        const values: number[] = new Array(nonzeroPerLabel);
        const step = Math.max(1, Math.floor(vocabSize / nonzeroPerLabel));
        const offset = li % step;
        for (let k = 0; k < nonzeroPerLabel; k++) {
          indices[k] = (offset + k * step) % vocabSize;
          values[k] = 0.001 + ((li + k) % 100) / 100;
        }
        // The loader requires ascending indices? It doesn't — it just lifts
        // into typed arrays. Sort anyway to match what export.py emits.
        const order = indices
          .map((v, i) => [v, i] as [number, number])
          .sort((a, b) => a[0] - b[0]);
        const sortedIndices = order.map(([v]) => v);
        const sortedValues = order.map(([, i]) => values[i]);
        labels.push({
          id: `Label_${li}`,
          name: `Label_${li}`,
          enabled: li % 7 !== 0, // disable ~14% to exercise that branch
          threshold: 0.3 + (li % 50) / 100,
          intercept: -1.5 + (li % 10) * 0.1,
          weights: { indices: sortedIndices, values: sortedValues },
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

    it("loads a 500-label, 50k-vocab artifact with the expected structure", async () => {
      const p = writeSyntheticArtifact(50_000, 500, 5_000);
      const model = await loadModel(p);

      expect(model.metadata.vocabSize).toBe(50_000);
      expect(model.metadata.labelCount).toBe(500);
      expect(model.vocab.size).toBe(50_000);
      expect(model.idf.length).toBe(50_000);
      expect(model.labels).toHaveLength(500);

      // Spot-check a label's typed arrays.
      const first = model.labels[0]!;
      expect(first.weights.indices).toBeInstanceOf(Int32Array);
      expect(first.weights.values).toBeInstanceOf(Float64Array);
      expect(first.weights.indices.length).toBe(5_000);

      // Disabled labels survive the load.
      const disabled = model.labels.filter((l) => !l.enabled);
      expect(disabled.length).toBeGreaterThan(0);
    }, 30_000);

    it("loaded realistic-scale artifact stays under 200MB heap delta", async () => {
      // Best-effort: GC isn't guaranteed without --expose-gc, but a generous
      // budget is fine — the realistic worst case is much smaller than 200MB
      // for sparse storage at our typical density.
      const before = process.memoryUsage().heapUsed;
      const p = writeSyntheticArtifact(50_000, 500, 5_000);
      const model = await loadModel(p);
      const after = process.memoryUsage().heapUsed;
      const deltaMB = (after - before) / (1024 * 1024);

      expect(model.labels).toHaveLength(500);
      expect(deltaMB).toBeLessThan(200);
    }, 30_000);

    it("loaded example.json stays well under 1MB heap delta", async () => {
      const before = process.memoryUsage().heapUsed;
      const model = await loadModel(EXAMPLE_PATH);
      const after = process.memoryUsage().heapUsed;
      const deltaMB = (after - before) / (1024 * 1024);
      expect(model.labels).toHaveLength(5);
      expect(deltaMB).toBeLessThan(1);
    });
  });
});
