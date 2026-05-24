import { describe, expect, it } from "vitest";

import { isS3Uri, parseS3Uri } from "../../src/cloud/s3.js";

describe("isS3Uri", () => {
  it("recognizes s3:// URIs", () => {
    expect(isS3Uri("s3://bucket/object.json")).toBe(true);
  });

  it("rejects local paths, other schemes, and undefined", () => {
    expect(isS3Uri("models/current.json")).toBe(false);
    expect(isS3Uri("/app/config/config.yml")).toBe(false);
    expect(isS3Uri("gs://bucket/object.json")).toBe(false);
    expect(isS3Uri(undefined)).toBe(false);
  });
});

describe("parseS3Uri", () => {
  it("splits bucket and object", () => {
    expect(parseS3Uri("s3://gst-artifacts/models/current.json")).toEqual({
      bucket: "gst-artifacts",
      object: "models/current.json",
    });
  });

  it("preserves nested object paths", () => {
    expect(parseS3Uri("s3://b/a/deep/key.json").object).toBe("a/deep/key.json");
  });

  it("throws on a non-s3:// value", () => {
    expect(() => parseS3Uri("models/current.json")).toThrow(/s3:\/\//);
  });

  it("throws when the object key is missing", () => {
    expect(() => parseS3Uri("s3://bucket-only")).toThrow(/bucket\/object/);
    expect(() => parseS3Uri("s3://bucket/")).toThrow(/bucket\/object/);
  });
});
