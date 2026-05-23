import { describe, expect, it } from "vitest";

import { ActivityBuffer, type ActivityEntry } from "../../src/ui/activity.js";

function entry(messageId: string): ActivityEntry {
  return {
    messageId,
    modelVersion: 1,
    proposed: ["Label_1"],
    applied: ["Label_1"],
    dryRun: false,
    at: new Date().toISOString(),
  };
}

describe("ActivityBuffer", () => {
  it("returns recorded entries most-recent-first", () => {
    const buf = new ActivityBuffer(10);
    buf.record(entry("a"));
    buf.record(entry("b"));
    buf.record(entry("c"));
    expect(buf.recent().map((e) => e.messageId)).toEqual(["c", "b", "a"]);
  });

  it("evicts the oldest entries past capacity", () => {
    const buf = new ActivityBuffer(2);
    buf.record(entry("a"));
    buf.record(entry("b"));
    buf.record(entry("c"));
    expect(buf.recent().map((e) => e.messageId)).toEqual(["c", "b"]);
  });

  it("limits recent(n) to the n most-recent entries", () => {
    const buf = new ActivityBuffer(10);
    for (const id of ["a", "b", "c", "d"]) buf.record(entry(id));
    expect(buf.recent(2).map((e) => e.messageId)).toEqual(["d", "c"]);
  });

  it("starts empty", () => {
    expect(new ActivityBuffer().recent()).toEqual([]);
  });
});
