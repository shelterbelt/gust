import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ObjectLocation, ObjectStore } from "../../src/cloud/objectStore.js";
import { logUriFor, readRunLog, readRuns } from "../../src/ui/training/runs.js";

const RUNS_URI = "s3://gst-artifacts/runs/history.jsonl";

/** Fake store: download writes whatever the key maps to, or throws (missing). */
function storeWith(objects: Record<string, string>): ObjectStore {
  return {
    async download(loc: ObjectLocation, destPath: string) {
      const body = objects[loc.object];
      if (body === undefined) throw Object.assign(new Error("not found"), { code: 404 });
      writeFileSync(destPath, body);
    },
    async getGeneration() {
      return "1";
    },
  };
}

const RUN = {
  id: "20260530t000000-0001-train",
  operation: "train",
  version: "20260530",
  status: "succeeded",
  started_at: "2026-05-30T00:00:00",
  finished_at: "2026-05-30T00:05:00",
};

describe("logUriFor", () => {
  it("derives the sibling log key from the history URI", () => {
    expect(logUriFor(RUNS_URI, "r1")).toBe("s3://gst-artifacts/runs/logs/r1.log");
  });
});

describe("readRuns", () => {
  it("parses JSONL newest-first", async () => {
    const older = { ...RUN, id: "a", started_at: "2026-05-30T00:00:00" };
    const newer = { ...RUN, id: "b", started_at: "2026-05-30T01:00:00" };
    const jsonl = `${JSON.stringify(older)}\n${JSON.stringify(newer)}\n`;
    const runs = await readRuns(RUNS_URI, storeWith({ "runs/history.jsonl": jsonl }));
    expect(runs.map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("returns [] when the index is missing", async () => {
    expect(await readRuns(RUNS_URI, storeWith({}))).toEqual([]);
  });

  it("skips malformed lines instead of failing", async () => {
    const jsonl = `${JSON.stringify(RUN)}\nnot json\n`;
    const runs = await readRuns(RUNS_URI, storeWith({ "runs/history.jsonl": jsonl }));
    expect(runs).toHaveLength(1);
  });
});

describe("readRunLog", () => {
  it("downloads the sibling log object", async () => {
    const store = storeWith({ "runs/logs/r1.log": "line one\nline two" });
    expect(await readRunLog(RUNS_URI, "r1", store)).toBe("line one\nline two");
  });

  it("returns null when the log is missing", async () => {
    expect(await readRunLog(RUNS_URI, "r1", storeWith({}))).toBeNull();
  });

  it("rejects ids that aren't run-id shaped (no odd object keys)", async () => {
    const store = storeWith({ "runs/logs/../../etc.log": "secret" });
    expect(await readRunLog(RUNS_URI, "../../etc", store)).toBeNull();
  });
});
