import { describe, expect, it } from "vitest";

import type { GmailMessage } from "../../src/gmail/types.js";
import type { LabelPrediction } from "../../src/model/predict.js";
import type { Model } from "../../src/model/types.js";
import type { ApplyResult } from "../../src/pipeline/apply.js";
import { toNewAssessment, type CaptureInput } from "../../src/ui/assessments/capture.js";

const MODEL = {
  modelVersion: 7,
  labels: [
    { id: "Label_1", name: "Work", threshold: 0.5 },
    { id: "Label_2", name: "Receipts", threshold: 0.4 },
  ],
} as unknown as Model;

function message(overrides: Partial<GmailMessage> = {}): GmailMessage {
  return {
    id: "m1",
    threadId: "t1",
    snippet: "hello there",
    internalDate: "1716638400000",
    payload: {
      headers: [
        { name: "Subject", value: "Quarterly numbers" },
        { name: "From", value: '"Acme Billing" <billing@acme.com>' },
      ],
    },
    ...overrides,
  };
}

const PREDICTIONS: LabelPrediction[] = [
  { labelId: "Label_1", score: 0.9, applied: true },
  { labelId: "Label_2", score: 0.1, applied: false },
];

const RESULT: ApplyResult = {
  proposed: ["Label_1"],
  applied: ["Label_1"],
  alreadyPresent: [],
};

function input(overrides: Partial<CaptureInput> = {}): CaptureInput {
  return {
    messageId: "m1",
    message: message(),
    predictions: PREDICTIONS,
    result: RESULT,
    model: MODEL,
    source: "poll",
    dryRun: false,
    assessedAt: "2026-05-25T12:00:00.000Z",
    ...overrides,
  };
}

describe("toNewAssessment", () => {
  it("extracts subject, sender address + display name, and message metadata", () => {
    const a = toNewAssessment(input());
    expect(a.subject).toBe("Quarterly numbers");
    expect(a.sender).toBe("billing@acme.com");
    expect(a.senderName).toBe("Acme Billing");
    expect(a.threadId).toBe("t1");
    expect(a.snippet).toBe("hello there");
    expect(a.internalDate).toBe("1716638400000");
  });

  it("resolves score label names from the model, falling back to the id", () => {
    const preds: LabelPrediction[] = [
      ...PREDICTIONS,
      { labelId: "Label_unknown", score: 0.5, applied: false },
    ];
    const a = toNewAssessment(input({ predictions: preds }));
    expect(a.scores).toEqual([
      { labelId: "Label_1", labelName: "Work", score: 0.9, threshold: 0.5, applied: true },
      { labelId: "Label_2", labelName: "Receipts", score: 0.1, threshold: 0.4, applied: false },
      // Unknown label (not in the model) falls back to id + threshold 0.
      { labelId: "Label_unknown", labelName: "Label_unknown", score: 0.5, threshold: 0, applied: false },
    ]);
  });

  it("carries through the apply decision and run context", () => {
    const a = toNewAssessment(input({ source: "reclassify", dryRun: true }));
    expect(a.proposed).toEqual(["Label_1"]);
    expect(a.applied).toEqual(["Label_1"]);
    expect(a.alreadyPresent).toEqual([]);
    expect(a.source).toBe("reclassify");
    expect(a.dryRun).toBe(true);
    expect(a.modelVersion).toBe(7);
    expect(a.assessedAt).toBe("2026-05-25T12:00:00.000Z");
  });

  it("handles a From header with no display name", () => {
    const a = toNewAssessment(input({ message: message({ payload: { headers: [{ name: "From", value: "plain@example.com" }] } }) }));
    expect(a.sender).toBe("plain@example.com");
    expect(a.senderName).toBeUndefined();
    expect(a.subject).toBeUndefined();
  });
});
