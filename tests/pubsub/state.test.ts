import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HistoryStateStore } from "../../src/pubsub/state.js";

describe("HistoryStateStore", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-state-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns undefined when no file exists", async () => {
    const store = new HistoryStateStore(join(tmpDir, "history.json"));
    expect(await store.read()).toBeUndefined();
  });

  it("round-trips a write and read", async () => {
    const path = join(tmpDir, "history.json");
    const store = new HistoryStateStore(path);
    const value = {
      accountEmail: "you@example.com",
      lastHistoryId: "98765",
      lastProcessedAt: "2026-05-17T12:00:00.000Z",
    };
    await store.write(value);
    expect(await store.read()).toEqual(value);
  });

  it("creates the parent directory if missing", async () => {
    const path = join(tmpDir, "nested", "state", "history.json");
    const store = new HistoryStateStore(path);
    await store.write({
      accountEmail: "you@example.com",
      lastHistoryId: "1",
      lastProcessedAt: "2026-05-17T12:00:00.000Z",
    });
    expect(await store.read()).toBeDefined();
  });

  it("writes atomically (no .tmp file remains)", async () => {
    const path = join(tmpDir, "history.json");
    const store = new HistoryStateStore(path);
    await store.write({
      accountEmail: "you@example.com",
      lastHistoryId: "1",
      lastProcessedAt: "2026-05-17T12:00:00.000Z",
    });
    expect(() => readFileSync(`${path}.tmp`)).toThrow();
  });

  it("rejects an invalid stored file", async () => {
    const path = join(tmpDir, "history.json");
    const store = new HistoryStateStore(path);
    await store.write({
      accountEmail: "you@example.com",
      lastHistoryId: "1",
      lastProcessedAt: "2026-05-17T12:00:00.000Z",
    });
    // Corrupt the file.
    const fs = await import("node:fs/promises");
    await fs.writeFile(path, JSON.stringify({ accountEmail: "x" }));
    await expect(store.read()).rejects.toThrow();
  });
});
