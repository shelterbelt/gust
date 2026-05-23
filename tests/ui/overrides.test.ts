import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DryRunState, OverridesStore } from "../../src/ui/overrides.js";

describe("DryRunState", () => {
  it("gets and sets the current value", () => {
    const state = new DryRunState(true);
    expect(state.get()).toBe(true);
    state.set(false);
    expect(state.get()).toBe(false);
  });
});

describe("OverridesStore", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gst-ov-"));
    path = join(dir, "overrides.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns {} when the file does not exist", async () => {
    expect(await new OverridesStore(path).read()).toEqual({});
  });

  it("round-trips a written dryRun override", async () => {
    const store = new OverridesStore(path);
    await store.writeDryRun(false);
    expect(await store.read()).toEqual({ dryRun: false });

    await store.writeDryRun(true);
    expect(await store.read()).toEqual({ dryRun: true });
  });

  it("writes valid JSON", async () => {
    const store = new OverridesStore(path);
    await store.writeDryRun(false);
    expect(() => JSON.parse(readFileSync(path, "utf8"))).not.toThrow();
  });

  it("returns {} for a corrupt file rather than throwing", async () => {
    writeFileSync(path, "{ not json");
    expect(await new OverridesStore(path).read()).toEqual({});
  });

  it("ignores a non-boolean dryRun in the file", async () => {
    writeFileSync(path, JSON.stringify({ dryRun: "yes" }));
    expect(await new OverridesStore(path).read()).toEqual({});
  });
});
