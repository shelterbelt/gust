import { describe, expect, it } from "vitest";

import { isGsUri, parseGsUri } from "../../src/cloud/gcs.js";

describe("isGsUri", () => {
  it("recognizes gs:// URIs", () => {
    expect(isGsUri("gs://bucket/object.json")).toBe(true);
  });

  it("rejects local paths, other schemes, and undefined", () => {
    expect(isGsUri("models/current.json")).toBe(false);
    expect(isGsUri("/app/config/config.yml")).toBe(false);
    expect(isGsUri("s3://bucket/object.json")).toBe(false);
    expect(isGsUri(undefined)).toBe(false);
  });
});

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
