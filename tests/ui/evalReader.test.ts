import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ObjectLocation, ObjectStore } from "../../src/cloud/objectStore.js";
import { readEval } from "../../src/ui/training/eval.js";

/** Fake store: download writes the given JSON to destPath; or throws (missing). */
function storeReturning(json: unknown): ObjectStore {
  return {
    async download(_loc: ObjectLocation, destPath: string) {
      writeFileSync(destPath, JSON.stringify(json));
    },
    async getGeneration() {
      return "1";
    },
  };
}

function storeMissing(): ObjectStore {
  return {
    async download() {
      throw Object.assign(new Error("not found"), { code: 404 });
    },
    async getGeneration() {
      return "";
    },
  };
}

describe("readEval", () => {
  it("downloads eval/latest.json from the bucket and parses it", async () => {
    const metrics = { model_version: 7, micro_f1: 0.81, macro_f1: 0.66 };
    const result = await readEval("gst-artifacts", storeReturning(metrics));
    expect(result).toEqual(metrics);
  });

  it("returns null when the object is missing", async () => {
    expect(await readEval("gst-artifacts", storeMissing())).toBeNull();
  });

  it("returns null when the object is not valid JSON", async () => {
    const store: ObjectStore = {
      async download(_loc, destPath) {
        writeFileSync(destPath, "not json");
      },
      async getGeneration() {
        return "1";
      },
    };
    expect(await readEval("gst-artifacts", store)).toBeNull();
  });
});
