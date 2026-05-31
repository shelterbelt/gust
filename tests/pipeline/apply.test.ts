import { describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import type { GmailMessage } from "../../src/gmail/types.js";
import type { LabelPrediction } from "../../src/model/predict.js";
import { applyPredictions } from "../../src/pipeline/apply.js";
import type { Logger } from "../../src/pubsub/worker.js";

function makeGmail(): { client: GmailClient; addLabels: ReturnType<typeof vi.fn> } {
  const addLabels = vi.fn(async (_id: string, _labels: readonly string[]) => {});
  return {
    client: { addLabels } as unknown as GmailClient,
    addLabels,
  };
}

function makeLogger(): Logger & { entries: object[] } {
  const entries: object[] = [];
  return {
    info: (obj) => entries.push({ level: "info", ...obj }),
    warn: (obj) => entries.push({ level: "warn", ...obj }),
    error: (obj) => entries.push({ level: "error", ...obj }),
    entries,
  };
}

function msg(id: string, labelIds: string[]): GmailMessage {
  return { id, threadId: `t-${id}`, labelIds };
}

function pred(labelId: string, applied: boolean, score = 0.7): LabelPrediction {
  return { labelId, score, applied };
}

describe("applyPredictions — additive-only behavior", () => {
  it("(a) applies all predicted labels when none are already present", async () => {
    const { client, addLabels } = makeGmail();
    const result = await applyPredictions(
      msg("m1", []),
      [pred("Label_A", true), pred("Label_B", true)],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    expect(result.applied).toEqual(["Label_A", "Label_B"]);
    expect(result.alreadyPresent).toEqual([]);
    expect(addLabels).toHaveBeenCalledOnce();
    expect(addLabels).toHaveBeenCalledWith("m1", ["Label_A", "Label_B"]);
  });

  it("(b) applies only the diff when some predicted labels are already present", async () => {
    const { client, addLabels } = makeGmail();
    const result = await applyPredictions(
      msg("m1", ["Label_A"]),
      [pred("Label_A", true), pred("Label_B", true)],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    expect(result.applied).toEqual(["Label_B"]);
    expect(result.alreadyPresent).toEqual(["Label_A"]);
    expect(addLabels).toHaveBeenCalledWith("m1", ["Label_B"]);
  });

  it("(c) makes no API call when all predicted labels are already present", async () => {
    const { client, addLabels } = makeGmail();
    const result = await applyPredictions(
      msg("m1", ["Label_A", "Label_B"]),
      [pred("Label_A", true), pred("Label_B", true)],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    expect(result.applied).toEqual([]);
    expect(result.alreadyPresent).toEqual(["Label_A", "Label_B"]);
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("(d) leaves user labels alone — additive behavior with non-predicted labels present", async () => {
    const { client, addLabels } = makeGmail();
    await applyPredictions(
      msg("m1", ["INBOX", "Label_USER_ONLY"]),
      [pred("Label_A", true), pred("Label_B", true)],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    // Both predicted labels go through; nothing about INBOX or
    // Label_USER_ONLY is touched.
    expect(addLabels).toHaveBeenCalledWith("m1", ["Label_A", "Label_B"]);
  });

  it("skips predictions whose applied flag is false (below threshold or disabled)", async () => {
    const { client, addLabels } = makeGmail();
    const result = await applyPredictions(
      msg("m1", []),
      [
        pred("Label_A", true),
        pred("Label_B", false), // below threshold
        pred("Label_C", false), // disabled
      ],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    expect(result.proposed).toEqual(["Label_A"]);
    expect(addLabels).toHaveBeenCalledWith("m1", ["Label_A"]);
  });

  it("handles a message with no labelIds field (undefined → empty set)", async () => {
    const { client, addLabels } = makeGmail();
    const message: GmailMessage = { id: "m1", threadId: "t1" }; // no labelIds
    await applyPredictions(
      message,
      [pred("Label_A", true)],
      { gmail: client, logger: makeLogger(), modelVersion: 1 },
    );
    expect(addLabels).toHaveBeenCalledWith("m1", ["Label_A"]);
  });
});

describe("applyPredictions — dry-run mode", () => {
  it("does not call addLabels but still records would-be applies in the log", async () => {
    const { client, addLabels } = makeGmail();
    const logger = makeLogger();
    const result = await applyPredictions(
      msg("m1", []),
      [pred("Label_A", true), pred("Label_B", true)],
      { gmail: client, logger, modelVersion: 1, dryRun: true },
    );
    expect(addLabels).not.toHaveBeenCalled();
    expect(result.applied).toEqual([]); // nothing actually sent
    expect(result.proposed).toEqual(["Label_A", "Label_B"]); // would-be applies
    const entry = logger.entries[0] as Record<string, unknown>;
    expect(entry.dryRun).toBe(true);
    expect(entry.proposed).toEqual(["Label_A", "Label_B"]);
  });
});

describe("applyPredictions — logging", () => {
  it("emits one structured info line with the documented fields", async () => {
    const { client } = makeGmail();
    const logger = makeLogger();
    await applyPredictions(
      msg("m1", ["Label_A"]),
      [pred("Label_A", true, 0.9), pred("Label_B", true, 0.7), pred("Label_C", false, 0.3)],
      { gmail: client, logger, modelVersion: 42 },
    );
    expect(logger.entries).toHaveLength(1);
    const entry = logger.entries[0] as Record<string, unknown>;
    expect(entry.messageId).toBe("m1");
    expect(entry.modelVersion).toBe(42);
    expect(entry.dryRun).toBe(false);
    expect(entry.predictions).toEqual([
      { labelId: "Label_A", score: 0.9, applied: true },
      { labelId: "Label_B", score: 0.7, applied: true },
      { labelId: "Label_C", score: 0.3, applied: false },
    ]);
    expect(entry.proposed).toEqual(["Label_A", "Label_B"]);
    expect(entry.alreadyPresent).toEqual(["Label_A"]);
    expect(entry.applied).toEqual(["Label_B"]);
  });
});
