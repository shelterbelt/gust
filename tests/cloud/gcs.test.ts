import { describe, expect, it } from "vitest";

import {
  downloadObject,
  getGeneration,
  isGsUri,
  parseGsUri,
  type GsLocation,
  type ObjectStore,
} from "../../src/cloud/gcs.js";

// ---- A recording fake store so tests never touch a real GCS client --------

function makeStore(generation = "1"): {
  store: ObjectStore;
  calls: { download: { loc: GsLocation; dest: string }[]; generation: GsLocation[] };
} {
  const calls = {
    download: [] as { loc: GsLocation; dest: string }[],
    generation: [] as GsLocation[],
  };
  const store: ObjectStore = {
    async download(loc, destPath) {
      calls.download.push({ loc, dest: destPath });
    },
    async getGeneration(loc) {
      calls.generation.push(loc);
      return generation;
    },
  };
  return { store, calls };
}

// ---- isGsUri --------------------------------------------------------------

describe("isGsUri", () => {
  it("recognizes gs:// URIs", () => {
    expect(isGsUri("gs://bucket/object.json")).toBe(true);
  });

  it("rejects local paths and undefined", () => {
    expect(isGsUri("models/current.json")).toBe(false);
    expect(isGsUri("/app/config/config.yml")).toBe(false);
    expect(isGsUri(undefined)).toBe(false);
  });
});

// ---- parseGsUri -----------------------------------------------------------

describe("parseGsUri", () => {
  it("splits bucket and object", () => {
    expect(parseGsUri("gs://gst-artifacts/models/current.json")).toEqual({
      bucket: "gst-artifacts",
      object: "models/current.json",
    });
  });

  it("preserves nested object paths", () => {
    expect(parseGsUri("gs://b/a/deep/key.json").object).toBe("a/deep/key.json");
  });

  it("throws on a non-gs:// value", () => {
    expect(() => parseGsUri("models/current.json")).toThrow(/gs:\/\//);
  });

  it("throws when the object key is missing", () => {
    expect(() => parseGsUri("gs://bucket-only")).toThrow(/bucket\/object/);
    expect(() => parseGsUri("gs://bucket/")).toThrow(/bucket\/object/);
  });
});

// ---- downloadObject / getGeneration (with injected fake) ------------------

describe("downloadObject", () => {
  it("downloads the parsed location to the destination path", async () => {
    const { store, calls } = makeStore();
    await downloadObject("gs://gst-artifacts/models/current.json", "/tmp/current.json", store);
    expect(calls.download).toEqual([
      { loc: { bucket: "gst-artifacts", object: "models/current.json" }, dest: "/tmp/current.json" },
    ]);
  });
});

describe("getGeneration", () => {
  it("returns the object's generation as a string", async () => {
    const { store, calls } = makeStore("1750000000000001");
    const gen = await getGeneration("gs://gst-artifacts/models/current.json", store);
    expect(gen).toBe("1750000000000001");
    expect(calls.generation).toEqual([{ bucket: "gst-artifacts", object: "models/current.json" }]);
  });
});
