import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import { HistoryStateStore } from "../../src/pubsub/state.js";
import {
  PermanentError,
  Worker,
  type Logger,
  type PubsubMessage,
  type PubsubSubscription,
} from "../../src/pubsub/worker.js";

// ---- Fakes --------------------------------------------------------------

interface CapturedMsg {
  id: string;
  data: Buffer;
  acks: number;
  nacks: number;
}

function makeMsg(id: string, payload: object | string): {
  msg: PubsubMessage;
  captured: CapturedMsg;
} {
  const body =
    typeof payload === "string" ? Buffer.from(payload) : Buffer.from(JSON.stringify(payload));
  const captured: CapturedMsg = { id, data: body, acks: 0, nacks: 0 };
  const msg: PubsubMessage = {
    id,
    data: body,
    ack: () => {
      captured.acks++;
    },
    nack: () => {
      captured.nacks++;
    },
  };
  return { msg, captured };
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
      for (const h of handlers[event]!) {
        await h(arg);
      }
    },
  } as unknown as PubsubSubscription & {
    emit: (event: "message" | "error", arg: unknown) => Promise<void>;
  };
}

interface FakeGmail {
  client: GmailClient;
  setHistory: (start: string, refs: Array<{ id: string; threadId: string }>) => void;
  setError: (err: Error | undefined) => void;
  calls: string[]; // captured startHistoryId values
}

function makeFakeGmail(): FakeGmail {
  const history: Record<string, Array<{ id: string; threadId: string }>> = {};
  let error: Error | undefined;
  const calls: string[] = [];
  const client = {
    listAddedMessagesSince: async (startHistoryId: string) => {
      calls.push(startHistoryId);
      if (error) throw error;
      return history[startHistoryId] ?? [];
    },
  } as unknown as GmailClient;
  return {
    client,
    setHistory: (start, refs) => {
      history[start] = refs;
    },
    setError: (err) => {
      error = err;
    },
    calls,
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

// ---- Test setup ---------------------------------------------------------

interface Harness {
  worker: Worker;
  sub: ReturnType<typeof makeSubscription>;
  gmail: FakeGmail;
  state: HistoryStateStore;
  pipeline: ReturnType<typeof vi.fn>;
  logger: ReturnType<typeof makeLogger>;
  deadletterPath: string;
  tmpDir: string;
}

function makeHarness(tmpDir: string): Harness {
  const sub = makeSubscription();
  const gmail = makeFakeGmail();
  const state = new HistoryStateStore(join(tmpDir, "history.json"));
  const pipeline = vi.fn(async (_id: string) => {});
  const logger = makeLogger();
  const deadletterPath = join(tmpDir, "deadletter.jsonl");
  const worker = new Worker({
    subscription: sub,
    gmail: gmail.client,
    state,
    pipeline,
    watchedAccount: "you@example.com",
    deadletterPath,
    logger,
    now: () => new Date("2026-05-17T12:00:00Z"),
  });
  worker.start();
  return { worker, sub, gmail, state, pipeline, logger, deadletterPath, tmpDir };
}

// ---- Tests --------------------------------------------------------------

describe("Worker", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-worker-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("processes a notification: history.list → pipeline → state → ack", async () => {
    const h = makeHarness(tmpDir);
    h.gmail.setHistory("100", [
      { id: "msg-a", threadId: "t-a" },
      { id: "msg-b", threadId: "t-b" },
    ]);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-17T11:00:00Z",
    });

    const { msg, captured } = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: 250,
    });
    await h.sub.emit("message", msg);

    expect(h.pipeline).toHaveBeenCalledTimes(2);
    expect(h.pipeline).toHaveBeenNthCalledWith(1, "msg-a");
    expect(h.pipeline).toHaveBeenNthCalledWith(2, "msg-b");
    expect(captured.acks).toBe(1);
    expect(captured.nacks).toBe(0);

    const stored = await h.state.read();
    expect(stored?.lastHistoryId).toBe("250");
  });

  it("uses the notification historyId on first run (no prior state)", async () => {
    const h = makeHarness(tmpDir);
    h.gmail.setHistory("250", []);
    const { msg } = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: "250",
    });
    await h.sub.emit("message", msg);
    expect(h.gmail.calls).toEqual(["250"]);
  });

  it("ignores notifications for an unwatched account and acks", async () => {
    const h = makeHarness(tmpDir);
    const { msg, captured } = makeMsg("pubsub-1", {
      emailAddress: "other@example.com",
      historyId: "100",
    });
    await h.sub.emit("message", msg);
    expect(captured.acks).toBe(1);
    expect(captured.nacks).toBe(0);
    expect(h.pipeline).not.toHaveBeenCalled();
  });

  it("deadletters and acks on invalid payload", async () => {
    const h = makeHarness(tmpDir);
    const { msg, captured } = makeMsg("pubsub-1", "not-valid-json{{");
    await h.sub.emit("message", msg);
    expect(captured.acks).toBe(1);
    expect(captured.nacks).toBe(0);
    const dl = readFileSync(h.deadletterPath, "utf8").trim();
    expect(JSON.parse(dl).kind).toBe("invalid_payload");
  });

  it("nacks on transient Gmail failure (no PermanentError)", async () => {
    const h = makeHarness(tmpDir);
    h.gmail.setError(new Error("503 Service Unavailable"));
    const { msg, captured } = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: "200",
    });
    await h.sub.emit("message", msg);
    expect(captured.acks).toBe(0);
    expect(captured.nacks).toBe(1);
  });

  it("deadletters and acks on PermanentError from the pipeline", async () => {
    const h = makeHarness(tmpDir);
    h.gmail.setHistory("200", [{ id: "msg-x", threadId: "t-x" }]);
    h.pipeline.mockImplementation(async () => {
      throw new PermanentError("message not found");
    });
    const { msg, captured } = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: "200",
    });
    await h.sub.emit("message", msg);
    expect(captured.acks).toBe(1);
    expect(captured.nacks).toBe(0);
    const dl = readFileSync(h.deadletterPath, "utf8").trim();
    expect(JSON.parse(dl).kind).toBe("permanent");
  });

  it("survives restart: a new Worker reads the persisted historyId", async () => {
    const h1 = makeHarness(tmpDir);
    h1.gmail.setHistory("100", [{ id: "msg-a", threadId: "t-a" }]);
    await h1.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-17T11:00:00Z",
    });
    const { msg: m1 } = makeMsg("pubsub-1", {
      emailAddress: "you@example.com",
      historyId: "200",
    });
    await h1.sub.emit("message", m1);
    expect((await h1.state.read())?.lastHistoryId).toBe("200");

    // Simulate restart: brand-new harness over the same state file.
    const h2 = makeHarness(tmpDir);
    h2.gmail.setHistory("200", [{ id: "msg-b", threadId: "t-b" }]);
    const { msg: m2 } = makeMsg("pubsub-2", {
      emailAddress: "you@example.com",
      historyId: "300",
    });
    await h2.sub.emit("message", m2);

    expect(h2.gmail.calls).toEqual(["200"]); // resumed from persisted cursor
    expect(h2.pipeline).toHaveBeenCalledWith("msg-b");
  });
});
