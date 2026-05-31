import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import {
  AssessmentStore,
  type LabelScore,
  type NewAssessment,
} from "../../src/ui/assessments/store.js";

const SCORES: LabelScore[] = [
  { labelId: "Label_1", labelName: "Work", score: 0.91, threshold: 0.5, applied: true },
  { labelId: "Label_2", labelName: "Receipts", score: 0.12, threshold: 0.4, applied: false },
];

function make(overrides: Partial<NewAssessment> = {}): NewAssessment {
  return {
    messageId: "m1",
    threadId: "t1",
    assessedAt: "2026-05-25T12:00:00.000Z",
    source: "poll",
    modelVersion: 7,
    dryRun: true,
    subject: "Invoice from Acme",
    sender: "billing@acme.com",
    senderName: "Acme Billing",
    internalDate: "1716638400000",
    snippet: "Your invoice is attached",
    proposed: ["Label_1"],
    applied: [],
    alreadyPresent: [],
    scores: SCORES,
    ...overrides,
  };
}

describe("AssessmentStore", () => {
  let store: AssessmentStore;
  beforeEach(() => {
    store = new AssessmentStore(":memory:");
  });

  it("inserts and reads back a row with arrays + scores round-tripped", () => {
    const id = store.insert(make());
    expect(id).toBeGreaterThan(0);

    const { entries, nextCursor } = store.query();
    expect(nextCursor).toBeNull();
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    expect(e.messageId).toBe("m1");
    expect(e.subject).toBe("Invoice from Acme");
    expect(e.sender).toBe("billing@acme.com");
    expect(e.dryRun).toBe(true);
    expect(e.proposed).toEqual(["Label_1"]);
    expect(e.applied).toEqual([]);

    const detail = store.historyForMessage("m1");
    expect(detail).toHaveLength(1);
    expect(detail[0]!.scores).toEqual(SCORES);
    expect(detail[0]!.snippet).toBe("Your invoice is attached");
    expect(detail[0]!.internalDate).toBe("1716638400000");
  });

  it("returns most-recent-first by assessed_at", () => {
    store.insert(make({ messageId: "a", assessedAt: "2026-05-25T10:00:00.000Z" }));
    store.insert(make({ messageId: "b", assessedAt: "2026-05-25T12:00:00.000Z" }));
    store.insert(make({ messageId: "c", assessedAt: "2026-05-25T11:00:00.000Z" }));

    expect(store.query().entries.map((e) => e.messageId)).toEqual(["b", "c", "a"]);
  });

  describe("filters", () => {
    beforeEach(() => {
      store.insert(
        make({
          messageId: "work",
          subject: "Quarterly planning",
          sender: "boss@corp.com",
          source: "poll",
          dryRun: true,
          proposed: ["Label_1"],
          applied: ["Label_1"],
        }),
      );
      store.insert(
        make({
          messageId: "receipt",
          subject: "Receipt",
          sender: "store@shop.com",
          source: "reclassify",
          dryRun: false,
          proposed: ["Label_2"],
          applied: [],
        }),
      );
    });

    it("q matches subject or sender, case-insensitively", () => {
      expect(store.query({ q: "QUARTERLY" }).entries.map((e) => e.messageId)).toEqual(["work"]);
      expect(store.query({ q: "shop.com" }).entries.map((e) => e.messageId)).toEqual(["receipt"]);
    });

    it("treats LIKE wildcards in q literally", () => {
      store.insert(make({ messageId: "lit", subject: "a_b discount", sender: "x@y.com" }));
      // `_` must match a literal underscore, not any character.
      expect(store.query({ q: "a_b" }).entries.map((e) => e.messageId)).toEqual(["lit"]);
      expect(store.query({ q: "aXb" }).entries).toHaveLength(0);
      // `%` is literal too.
      expect(store.query({ q: "100%" }).entries).toHaveLength(0);
    });

    it("label matches proposed or applied exactly (no wildcard/partial collisions)", () => {
      expect(store.query({ label: "Label_1" }).entries.map((e) => e.messageId)).toEqual(["work"]);
      expect(store.query({ label: "Label_2" }).entries.map((e) => e.messageId)).toEqual([
        "receipt",
      ]);
      // "Label_1" must not match "Label_12" (length) nor "LabelX1" (the `_`
      // would be a single-char wildcard under a naive LIKE).
      store.insert(make({ messageId: "longer", proposed: ["Label_12"], applied: [] }));
      store.insert(make({ messageId: "wild", proposed: ["LabelX1"], applied: [] }));
      expect(store.query({ label: "Label_1" }).entries.map((e) => e.messageId)).toEqual(["work"]);
    });

    it("source and dryRun filter, and combine (AND)", () => {
      expect(store.query({ source: "reclassify" }).entries.map((e) => e.messageId)).toEqual([
        "receipt",
      ]);
      expect(store.query({ dryRun: false }).entries.map((e) => e.messageId)).toEqual(["receipt"]);
      expect(store.query({ source: "poll", dryRun: false }).entries).toHaveLength(0);
      expect(store.query({ source: "poll", dryRun: true }).entries.map((e) => e.messageId)).toEqual(
        ["work"],
      );
    });
  });

  it("falls back to the default limit when limit is not finite", () => {
    store.insert(make({ messageId: "a" }));
    // A malformed `?limit=abc` reaches the store as NaN; must not throw or bind NaN.
    expect(() => store.query({ limit: Number.NaN })).not.toThrow();
    expect(store.query({ limit: Number.NaN }).entries.map((e) => e.messageId)).toEqual(["a"]);
  });

  it("paginates with a stable cursor and reports nextCursor=null on the last page", () => {
    for (let i = 0; i < 5; i++) {
      const n = String(i).padStart(2, "0");
      store.insert(make({ messageId: `m${i}`, assessedAt: `2026-05-25T12:00:${n}.000Z` }));
    }

    const page1 = store.query({ limit: 2 });
    expect(page1.entries.map((e) => e.messageId)).toEqual(["m4", "m3"]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = store.query({ limit: 2, before: page1.nextCursor! });
    expect(page2.entries.map((e) => e.messageId)).toEqual(["m2", "m1"]);

    const page3 = store.query({ limit: 2, before: page2.nextCursor! });
    expect(page3.entries.map((e) => e.messageId)).toEqual(["m0"]);
    expect(page3.nextCursor).toBeNull();
  });

  it("hasMessage reflects whether any event exists for a message", () => {
    expect(store.hasMessage("m1")).toBe(false);
    store.insert(make({ messageId: "m1" }));
    expect(store.hasMessage("m1")).toBe(true);
    expect(store.hasMessage("nope")).toBe(false);
  });

  it("keeps multiple events for the same message, newest-first", () => {
    store.insert(make({ messageId: "m", assessedAt: "2026-05-25T10:00:00.000Z", modelVersion: 6 }));
    store.insert(make({ messageId: "m", assessedAt: "2026-05-25T11:00:00.000Z", modelVersion: 7 }));

    const history = store.historyForMessage("m");
    expect(history).toHaveLength(2);
    expect(history.map((h) => h.modelVersion)).toEqual([7, 6]);
  });

  it("persists to disk and survives a reopen (restart), creating the parent dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "assess-"));
    const path = join(dir, "nested", "assessments.db"); // parent dir does not exist yet
    try {
      const first = new AssessmentStore(path);
      first.insert(make({ messageId: "durable" }));
      first.close();

      const reopened = new AssessmentStore(path);
      try {
        expect(reopened.query().entries.map((e) => e.messageId)).toEqual(["durable"]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes only rows older than the cutoff and returns the count", () => {
    store.insert(make({ messageId: "old", assessedAt: "2026-01-01T00:00:00.000Z" }));
    store.insert(make({ messageId: "new", assessedAt: "2026-05-25T00:00:00.000Z" }));

    const removed = store.prune("2026-03-01T00:00:00.000Z");
    expect(removed).toBe(1);
    expect(store.query().entries.map((e) => e.messageId)).toEqual(["new"]);
  });
});
