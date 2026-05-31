import { describe, expect, it } from "vitest";

import { formatSummary, parseArgs } from "../../src/cli/reclassify.js";

describe("parseArgs", () => {
  it("requires exactly one positional <messageId>", () => {
    expect(parseArgs([])).toEqual({ error: expect.stringContaining("exactly one") });
    expect(parseArgs(["a", "b"])).toEqual({ error: expect.stringContaining("exactly one") });
  });

  it("defaults dryRun to false", () => {
    expect(parseArgs(["abc"])).toEqual({ messageId: "abc", configPath: undefined, dryRun: false });
  });

  it("--dry-run flips dryRun true", () => {
    expect(parseArgs(["--dry-run", "abc"])).toMatchObject({ messageId: "abc", dryRun: true });
  });

  it("--config PATH captures the config path", () => {
    expect(parseArgs(["--config", "/tmp/cfg.yml", "abc"])).toMatchObject({
      messageId: "abc",
      configPath: "/tmp/cfg.yml",
    });
  });

  it("rejects unknown flags", () => {
    expect(parseArgs(["--nope", "abc"])).toEqual({ error: expect.stringContaining("--nope") });
  });
});

describe("formatSummary", () => {
  it("renders a multi-line summary listing proposed / alreadyPresent / applied", () => {
    const out = formatSummary("msg-1", {
      proposed: ["Label_A", "Label_B"],
      alreadyPresent: ["Label_A"],
      applied: ["Label_B"],
    });
    expect(out).toContain("Reclassified msg-1:");
    expect(out).toContain("proposed:       Label_A, Label_B");
    expect(out).toContain("alreadyPresent: Label_A");
    expect(out).toContain("applied:        Label_B");
  });

  it("shows '(none)' for empty arrays", () => {
    const out = formatSummary("msg-1", {
      proposed: [],
      alreadyPresent: [],
      applied: [],
    });
    expect(out).toContain("proposed:       (none)");
    expect(out).toContain("alreadyPresent: (none)");
    expect(out).toContain("applied:        (none)");
  });
});
