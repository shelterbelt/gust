import { describe, expect, it } from "vitest";

import {
  cutoffIso,
  DEFAULT_RETENTION_DAYS,
  resolveRetentionDays,
} from "../../src/ui/assessments/retention.js";

describe("resolveRetentionDays", () => {
  it("defaults to 90 days when unset, empty, zero, or unparseable", () => {
    expect(resolveRetentionDays(undefined)).toBe(DEFAULT_RETENTION_DAYS);
    expect(resolveRetentionDays("")).toBe(DEFAULT_RETENTION_DAYS);
    expect(resolveRetentionDays("   ")).toBe(DEFAULT_RETENTION_DAYS);
    expect(resolveRetentionDays("0")).toBe(DEFAULT_RETENTION_DAYS);
    expect(resolveRetentionDays("abc")).toBe(DEFAULT_RETENTION_DAYS);
  });

  it("uses a positive integer day count", () => {
    expect(resolveRetentionDays("30")).toBe(30);
    expect(resolveRetentionDays("7.9")).toBe(7); // floored
  });

  it("disables pruning for a negative sentinel", () => {
    expect(resolveRetentionDays("-1")).toBeNull();
  });
});

describe("cutoffIso", () => {
  it("returns the ISO timestamp N days before now", () => {
    const now = new Date("2026-05-25T00:00:00.000Z");
    expect(cutoffIso(90, now)).toBe("2026-02-24T00:00:00.000Z");
  });
});
