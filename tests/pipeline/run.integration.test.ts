import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import type { GmailMessage } from "../../src/gmail/types.js";
import { loadModel } from "../../src/model/load.js";
import { runPipeline } from "../../src/pipeline/run.js";
import { HistoryStateStore } from "../../src/pubsub/state.js";
import {
  Worker,
  type Logger,
  type PubsubMessage,
  type PubsubSubscription,
} from "../../src/pubsub/worker.js";

const EXAMPLE_MODEL = "models/example.json";

function loadJSON<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

interface CapturedAdd {
  messageId: string;
  labelIds: readonly string[];
}

function makeGmailFake(messages: Record<string, GmailMessage>): {
  client: GmailClient;
  adds: CapturedAdd[];
  historyStart?: string;
  historyResult: { id: string; threadId: string }[];
  setHistory: (start: string, refs: { id: string; threadId: string }[]) => void;
} {
  const adds: CapturedAdd[] = [];
  const historyByStart: Record<string, { id: string; threadId: string }[]> = {};
  const client = {
    getMessage: async (id: string) => {
      const m = messages[id];
      if (!m) throw new Error(`fake gmail: no message ${id}`);
      return m;
    },
    addLabels: async (messageId: string, labelIds: readonly string[]) => {
      adds.push({ messageId, labelIds: [...labelIds] });
    },
    listAddedMessagesSince: async (start: string) => historyByStart[start] ?? [],
  } as unknown as GmailClient;
  return {
    client,
    adds,
    historyResult: [],
    setHistory: (start, refs) => {
      historyByStart[start] = refs;
    },
  };
}

function makeSubscription(): PubsubSubscription & {
  emit: (event: "message" | "error", arg: unknown) => Promise<void>;
} {
  const handlers: Record<string, Array<(arg: unknown) => unknown>> = {
    message: [],
    error: [],
  };
  return {
    on: (event: string, handler: (arg: unknown) => unknown) => {
      handlers[event]!.push(handler);
    },
    close: async () => {},
    emit: async (event: "message" | "error", arg: unknown) => {
      for (const h of handlers[event]!) await h(arg);
    },
  } as unknown as PubsubSubscription & {
    emit: (event: "message" | "error", arg: unknown) => Promise<void>;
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

function makeMsg(id: string, payload: object): PubsubMessage {
  return {
    id,
    data: Buffer.from(JSON.stringify(payload)),
    ack: vi.fn(),
    nack: vi.fn(),
  };
}

// ---- runPipeline unit test ----------------------------------------------

/** m2 as it would arrive: payload preserved, but stripped of the
 *  Label_NEWSLETTER training label so the pipeline has something to add. */
function freshM2(): GmailMessage {
  const m2 = loadJSON<GmailMessage>("tests/fixtures/messages/m2.json");
  return { ...m2, labelIds: ["INBOX", "UNREAD"] };
}

describe("runPipeline", () => {
  it("fetches → predicts → applies for a real fixture against example.json", async () => {
    const model = await loadModel(EXAMPLE_MODEL);
    const gmail = makeGmailFake({ m2: freshM2() });
    const logger = makeLogger();

    const result = await runPipeline("m2", { gmail: gmail.client, model, logger });

    // m2 is the newsletter fixture; the example model's prediction snapshot
    // marks Label_NEWSLETTER applied=true. With Label_NEWSLETTER absent
    // from the message's current labels, the pipeline calls addLabels
    // exactly once with that one id.
    expect(gmail.adds).toHaveLength(1);
    expect(gmail.adds[0]!.labelIds).toEqual(["Label_NEWSLETTER"]);
    expect(result.applied).toEqual(["Label_NEWSLETTER"]);
  });

  it("respects dryRun: no addLabels call, but proposed is reported", async () => {
    const model = await loadModel(EXAMPLE_MODEL);
    const gmail = makeGmailFake({ m2: freshM2() });

    const result = await runPipeline("m2", {
      gmail: gmail.client,
      model,
      logger: makeLogger(),
      dryRun: true,
    });
    expect(gmail.adds).toHaveLength(0);
    expect(result.applied).toEqual([]);
    expect(result.proposed).toEqual(["Label_NEWSLETTER"]);
  });

  it("makes no API call when the predicted label is already on the message", async () => {
    // m2.json's labelIds contains Label_NEWSLETTER already. The
    // additive-only path must skip the API call entirely.
    const model = await loadModel(EXAMPLE_MODEL);
    const m2 = loadJSON<GmailMessage>("tests/fixtures/messages/m2.json");
    const gmail = makeGmailFake({ m2 });
    const result = await runPipeline("m2", {
      gmail: gmail.client,
      model,
      logger: makeLogger(),
    });
    expect(gmail.adds).toHaveLength(0);
    expect(result.applied).toEqual([]);
    expect(result.alreadyPresent).toEqual(["Label_NEWSLETTER"]);
  });
});

// ---- End-to-end: Pub/Sub → runPipeline → addLabels ----------------------

describe("worker + runPipeline integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-e2e-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("notification → history.list → runPipeline → addLabels with the predicted labels", async () => {
    const model = await loadModel(EXAMPLE_MODEL);
    const gmail = makeGmailFake({ m2: freshM2() });
    gmail.setHistory("100", [{ id: "m2", threadId: "t-m2" }]);

    const sub = makeSubscription();
    const state = new HistoryStateStore(join(tmpDir, "history.json"));
    await state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-17T11:00:00Z",
    });

    const logger = makeLogger();
    const worker = new Worker({
      subscription: sub,
      gmail: gmail.client,
      state,
      pipeline: (id) =>
        runPipeline(id, { gmail: gmail.client, model, logger }).then(() => undefined),
      watchedAccount: "you@example.com",
      deadletterPath: join(tmpDir, "deadletter.jsonl"),
      logger,
    });
    worker.start();

    const msg = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: 250,
    });
    await sub.emit("message", msg);

    expect(gmail.adds).toHaveLength(1);
    expect(gmail.adds[0]).toEqual({
      messageId: "m2",
      labelIds: ["Label_NEWSLETTER"],
    });
    expect((msg.ack as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    expect((msg.nack as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((await state.read())?.lastHistoryId).toBe("250");
  });
});
