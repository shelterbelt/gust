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
});
