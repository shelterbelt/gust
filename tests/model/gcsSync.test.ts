import { describe, expect, it } from "vitest";

import type { ObjectLocation, ObjectStore } from "../../src/cloud/objectStore.js";
import { GcsModelSync, resolvePollIntervalMs } from "../../src/model/gcsSync.js";
import type { Logger } from "../../src/pubsub/worker.js";

const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** Fake store with a settable generation and a one-shot failure switch. */
function makeStore(): {
  store: ObjectStore;
  setGeneration: (g: string) => void;
  failNext: () => void;
  downloads: { loc: ObjectLocation; dest: string }[];
} {
  let generation = "1";
  let fail = false;
  const downloads: { loc: ObjectLocation; dest: string }[] = [];
  const store: ObjectStore = {
    async getGeneration() {
      if (fail) {
        fail = false;
        throw new Error("transient GCS error");
      }
      return generation;
    },
    async download(loc, dest) {
      downloads.push({ loc, dest });
    },
  };
  return {
    store,
    setGeneration: (g) => {
      generation = g;
    },
    failNext: () => {
      fail = true;
    },
    downloads,
  };
}

function makeSync(store: ObjectStore, onChange: () => Promise<void>): GcsModelSync {
  return new GcsModelSync({
    uri: "s3://gst-artifacts/models/current.json",
    destPath: "/tmp/current.json",
    onChange,
    logger: silentLogger,
    store,
  });
}

describe("GcsModelSync", () => {
  it("does nothing when the generation is unchanged since the baseline", async () => {
    const { store, downloads } = makeStore();
    let changes = 0;
    const sync = makeSync(store, async () => {
      changes++;
    });

    await sync.primeBaseline();
    await sync.poll();

    expect(downloads).toHaveLength(0);
    expect(changes).toBe(0);
  });

  it("downloads to destPath and fires onChange when the generation changes", async () => {
    const { store, setGeneration, downloads } = makeStore();
    let changes = 0;
    const sync = makeSync(store, async () => {
      changes++;
    });

    await sync.primeBaseline(); // baseline generation "1"
    setGeneration("2");
    await sync.poll();

    expect(downloads).toEqual([
      {
        loc: { bucket: "gst-artifacts", object: "models/current.json" },
        dest: "/tmp/current.json",
      },
    ]);
    expect(changes).toBe(1);

    // A subsequent poll with no further change is a no-op.
    await sync.poll();
    expect(downloads).toHaveLength(1);
    expect(changes).toBe(1);
  });

  it("swallows store errors and does not fire onChange", async () => {
    const { store, failNext } = makeStore();
    let changes = 0;
    const sync = makeSync(store, async () => {
      changes++;
    });

    failNext();
    await expect(sync.poll()).resolves.toBeUndefined();
    expect(changes).toBe(0);
  });
});

describe("resolvePollIntervalMs", () => {
  it("defaults to 30s when GST_MODEL_POLL_SECONDS is unset", () => {
    expect(resolvePollIntervalMs({})).toBe(30_000);
  });

  it("converts a positive integer to milliseconds", () => {
    expect(resolvePollIntervalMs({ GST_MODEL_POLL_SECONDS: "10" })).toBe(10_000);
  });

  it("ignores non-numeric, zero, or negative values and falls back to the default", () => {
    expect(resolvePollIntervalMs({ GST_MODEL_POLL_SECONDS: "abc" })).toBe(30_000);
    expect(resolvePollIntervalMs({ GST_MODEL_POLL_SECONDS: "0" })).toBe(30_000);
    expect(resolvePollIntervalMs({ GST_MODEL_POLL_SECONDS: "-5" })).toBe(30_000);
  });
});
