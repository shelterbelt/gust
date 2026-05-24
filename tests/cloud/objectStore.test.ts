import { describe, expect, it } from "vitest";

import {
  downloadObject,
  getGeneration,
  isObjectUri,
  parseObjectUri,
  type ObjectLocation,
  type ObjectStore,
} from "../../src/cloud/objectStore.js";

// ---- A recording fake store so tests never touch a real cloud client ------

function makeStore(generation = "1"): {
  store: ObjectStore;
  calls: { download: { loc: ObjectLocation; dest: string }[]; generation: ObjectLocation[] };
} {
  const calls = {
    download: [] as { loc: ObjectLocation; dest: string }[],
    generation: [] as ObjectLocation[],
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

describe("isObjectUri", () => {
  it("recognizes both gs:// and s3:// URIs", () => {
    expect(isObjectUri("gs://bucket/object.json")).toBe(true);
    expect(isObjectUri("s3://bucket/object.json")).toBe(true);
  });

  it("rejects local paths and undefined", () => {
    expect(isObjectUri("models/current.json")).toBe(false);
    expect(isObjectUri("/app/config/config.yml")).toBe(false);
    expect(isObjectUri(undefined)).toBe(false);
  });
});

describe("parseObjectUri", () => {
  it("dispatches gs:// to the GCS parser", () => {
    expect(parseObjectUri("gs://b/models/current.json")).toEqual({
      bucket: "b",
      object: "models/current.json",
    });
  });

  it("dispatches s3:// to the S3 parser", () => {
    expect(parseObjectUri("s3://b/models/current.json")).toEqual({
      bucket: "b",
      object: "models/current.json",
    });
  });

  it("throws on a value that is neither scheme", () => {
    expect(() => parseObjectUri("models/current.json")).toThrow(/gs:\/\/ or s3:\/\//);
  });
});

describe("downloadObject", () => {
  it("downloads a gs:// location to the destination path", async () => {
    const { store, calls } = makeStore();
    await downloadObject("gs://gst-artifacts/models/current.json", "/tmp/current.json", store);
    expect(calls.download).toEqual([
      { loc: { bucket: "gst-artifacts", object: "models/current.json" }, dest: "/tmp/current.json" },
    ]);
  });

  it("downloads an s3:// location to the destination path", async () => {
    const { store, calls } = makeStore();
    await downloadObject("s3://gst-artifacts/models/current.json", "/tmp/current.json", store);
    expect(calls.download).toEqual([
      { loc: { bucket: "gst-artifacts", object: "models/current.json" }, dest: "/tmp/current.json" },
    ]);
  });
});

describe("getGeneration", () => {
  it("returns the object's change token as a string", async () => {
    const { store, calls } = makeStore('"etag-abc123"');
    const gen = await getGeneration("s3://gst-artifacts/models/current.json", store);
    expect(gen).toBe('"etag-abc123"');
    expect(calls.generation).toEqual([{ bucket: "gst-artifacts", object: "models/current.json" }]);
  });
});
