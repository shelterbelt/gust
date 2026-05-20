import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadModel } from "../../src/model/load.js";
import { ModelHolder, ModelHotReloader } from "../../src/model/hotReload.js";
import type { Logger } from "../../src/pubsub/worker.js";

function makeLogger(): Logger & { entries: object[] } {
  const entries: object[] = [];
  return {
    info: (obj) => entries.push({ level: "info", ...obj }),
    warn: (obj) => entries.push({ level: "warn", ...obj }),
    error: (obj) => entries.push({ level: "error", ...obj }),
    entries,
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (predicate()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv);
        reject(new Error("waitFor timed out"));
      }
    }, 25);
  });
}

describe("ModelHolder", () => {
  it("returns the initial model", async () => {
    const model = await loadModel("models/example.json");
    const holder = new ModelHolder(model);
    expect(holder.get()).toBe(model);
  });

  it("swap returns the previous model and stores the new one", async () => {
    const model1 = await loadModel("models/example.json");
    const model2 = await loadModel("models/example.json"); // same contents, distinct ref
    const holder = new ModelHolder(model1);

    const prev = holder.swap(model2);
    expect(prev).toBe(model1);
    expect(holder.get()).toBe(model2);
  });
});

describe("ModelHotReloader", () => {
  let tmpDir: string;
  let watchedPath: string;
  let reloader: ModelHotReloader | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-hot-"));
    watchedPath = join(tmpDir, "current.json");
    copyFileSync("models/example.json", watchedPath);
  });

  afterEach(() => {
    reloader?.stop();
    reloader = undefined;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // Manual-reload tests are reliable across platforms; the fs.watch
  // integration test below is a wider-margin smoke test of the wiring.

  it("manual reload picks up a new file and updates the holder", async () => {
    const initial = await loadModel(watchedPath);
    const holder = new ModelHolder(initial);
    const logger = makeLogger();
    reloader = new ModelHotReloader({ path: watchedPath, holder, logger });

    const text = await (await import("node:fs/promises")).readFile(watchedPath, "utf8");
    const modified = JSON.parse(text);
    modified.modelVersion = 99;
    writeFileSync(watchedPath, JSON.stringify(modified));

    await reloader.reload();
    expect(holder.get().modelVersion).toBe(99);
    expect(
      logger.entries.some((e: object) => {
        const entry = e as { level?: string; to?: number };
        return entry.to === 99 && entry.level === "info";
      }),
    ).toBe(true);
  });

  it("manual reload of a corrupt file keeps the previous model and logs an error", async () => {
    const initial = await loadModel(watchedPath);
    const holder = new ModelHolder(initial);
    const logger = makeLogger();
    reloader = new ModelHotReloader({ path: watchedPath, holder, logger });

    writeFileSync(watchedPath, "{not valid json");
    await reloader.reload();

    expect(holder.get()).toBe(initial);
    expect(
      logger.entries.some((e: object) => (e as { level: string }).level === "error"),
    ).toBe(true);
  });

  it("fs.watch integration: a file rewrite eventually triggers a reload", async () => {
    const initial = await loadModel(watchedPath);
    const holder = new ModelHolder(initial);
    const logger = makeLogger();
    reloader = new ModelHotReloader({
      path: watchedPath,
      holder,
      logger,
      debounceMs: 50,
    });
    reloader.start();

    // Let fs.watch initialize on macOS before the write.
    await new Promise((r) => setTimeout(r, 100));

    const fs = await import("node:fs/promises");
    const text = await fs.readFile(watchedPath, "utf8");
    const modified = JSON.parse(text);
    modified.modelVersion = 99;
    await fs.writeFile(watchedPath, JSON.stringify(modified));

    await waitFor(() => holder.get().modelVersion === 99, 5000);
    expect(holder.get().modelVersion).toBe(99);
  }, 10_000);

  it("stop() halts further reloads", async () => {
    const initial = await loadModel(watchedPath);
    const holder = new ModelHolder(initial);
    const logger = makeLogger();
    reloader = new ModelHotReloader({
      path: watchedPath,
      holder,
      logger,
      debounceMs: 50,
    });
    reloader.start();
    reloader.stop();

    const fs = await import("node:fs/promises");
    const text = await fs.readFile(watchedPath, "utf8");
    const modified = JSON.parse(text);
    modified.modelVersion = 99;
    await fs.writeFile(watchedPath, JSON.stringify(modified));

    await new Promise((r) => setTimeout(r, 500));
    expect(holder.get().modelVersion).toBe(1); // unchanged
  });
});
