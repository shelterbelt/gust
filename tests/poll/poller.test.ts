import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import { Poller, type PollerDeps } from "../../src/poll/poller.js";
import { HistoryStateStore } from "../../src/pubsub/state.js";
import { PermanentError, type Logger } from "../../src/pubsub/worker.js";

// ---- Fakes --------------------------------------------------------------

interface FakeGmail {
  client: GmailClient;
  setHistory: (
    start: string,
    result: { messages: { id: string; threadId: string }[]; latestHistoryId: string },
  ) => void;
  setProfile: (historyId: string) => void;
  calls: Array<{ kind: string; arg?: unknown }>;
}

function makeFakeGmail(): FakeGmail {
  const histories: Record<
    string,
    { messages: { id: string; threadId: string }[]; latestHistoryId: string }
  > = {};
  let profileHistoryId = "1";
  const calls: Array<{ kind: string; arg?: unknown }> = [];
  const client = {
    listHistorySince: async (start: string) => {
      calls.push({ kind: "listHistorySince", arg: start });
      return histories[start] ?? { messages: [], latestHistoryId: start };
    },
    getProfile: async () => {
      calls.push({ kind: "getProfile" });
      return { emailAddress: "you@example.com", historyId: profileHistoryId };
    },
  } as unknown as GmailClient;
  return {
    client,
    setHistory: (start, result) => {
      histories[start] = result;
    },
    setProfile: (id) => {
      profileHistoryId = id;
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

interface Harness {
  poller: Poller;
  gmail: FakeGmail;
  state: HistoryStateStore;
  pipeline: ReturnType<typeof vi.fn>;
  logger: ReturnType<typeof makeLogger>;
  deadletterPath: string;
}

function makeHarness(tmpDir: string, overrides: Partial<PollerDeps> = {}): Harness {
  const gmail = makeFakeGmail();
  const state = new HistoryStateStore(join(tmpDir, "history.json"));
  const pipeline = vi.fn(async (_id: string) => {});
  const logger = makeLogger();
  const deadletterPath = join(tmpDir, "deadletter.jsonl");
  const poller = new Poller({
    gmail: gmail.client,
    state,
    pipeline,
    watchedAccount: "you@example.com",
    intervalMs: 10_000, // long; we drive cycles manually
    deadletterPath,
    logger,
    now: () => new Date("2026-05-19T12:00:00Z"),
    ...overrides,
  });
  return { poller, gmail, state, pipeline, logger, deadletterPath };
}

// ---- Tests --------------------------------------------------------------

describe("Poller", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-poll-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("seeds the cursor from getProfile on first start", async () => {
    const h = makeHarness(tmpDir);
    h.gmail.setProfile("500");
    await h.poller.start();
    h.poller.stop();

    const stored = await h.state.read();
    expect(stored?.lastHistoryId).toBe("500");
    expect(h.gmail.calls.some((c) => c.kind === "getProfile")).toBe(true);
  });

  it("does not call getProfile when state already exists", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    await h.poller.start();
    h.poller.stop();
    expect(h.gmail.calls.some((c) => c.kind === "getProfile")).toBe(false);
  });

  it("pollOnce: fetches new messages, runs pipeline on each, advances cursor", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    h.gmail.setHistory("100", {
      messages: [
        { id: "m1", threadId: "t1" },
        { id: "m2", threadId: "t2" },
      ],
      latestHistoryId: "250",
    });

    await h.poller.pollOnce();

    expect(h.pipeline).toHaveBeenCalledTimes(2);
    expect(h.pipeline).toHaveBeenNthCalledWith(1, "m1");
    expect(h.pipeline).toHaveBeenNthCalledWith(2, "m2");
    const stored = await h.state.read();
    expect(stored?.lastHistoryId).toBe("250");
  });

  it("pollOnce: empty cycle still updates lastProcessedAt and respects latestHistoryId", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T10:00:00Z",
    });
    h.gmail.setHistory("100", { messages: [], latestHistoryId: "100" });

    await h.poller.pollOnce();

    expect(h.pipeline).not.toHaveBeenCalled();
    const stored = await h.state.read();
    expect(stored?.lastHistoryId).toBe("100");
    expect(stored?.lastProcessedAt).toBe("2026-05-19T12:00:00.000Z");
  });

  it("PermanentError on one message deadletters it but the cursor still advances", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    h.gmail.setHistory("100", {
      messages: [
        { id: "m-good", threadId: "t1" },
        { id: "m-bad", threadId: "t2" },
      ],
      latestHistoryId: "250",
    });
    h.pipeline.mockImplementation(async (id: string) => {
      if (id === "m-bad") throw new PermanentError("not found");
    });

    await h.poller.pollOnce();

    const dl = readFileSync(h.deadletterPath, "utf8").trim();
    const entry = JSON.parse(dl) as { messageId: string; kind: string };
    expect(entry.messageId).toBe("m-bad");
    expect(entry.kind).toBe("permanent");
    expect((await h.state.read())?.lastHistoryId).toBe("250");
  });

  it("transient pipeline failure logs a warning but does NOT deadletter", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    h.gmail.setHistory("100", {
      messages: [{ id: "m1", threadId: "t1" }],
      latestHistoryId: "250",
    });
    h.pipeline.mockImplementation(async () => {
      throw new Error("503 Service Unavailable");
    });

    await h.poller.pollOnce();

    expect(() => readFileSync(h.deadletterPath, "utf8")).toThrow();
    const warnings = h.logger.entries.filter(
      (e) => (e as { level: string }).level === "warn",
    );
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it("history.list failure during a cycle does not advance the cursor", async () => {
    const h = makeHarness(tmpDir);
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    // No history configured for "100" with explicit error — instead, swap
    // listHistorySince to throw.
    const gmail = h.gmail.client as unknown as {
      listHistorySince: () => Promise<unknown>;
    };
    gmail.listHistorySince = async () => {
      throw new Error("Gmail 503");
    };

    await h.poller.pollOnce();
    const stored = await h.state.read();
    expect(stored?.lastHistoryId).toBe("100"); // unchanged
  });

  it("stop() halts further scheduled polls", async () => {
    const h = makeHarness(tmpDir, { intervalMs: 25 });
    await h.state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-19T11:00:00Z",
    });
    h.gmail.setHistory("100", {
      messages: [{ id: "m1", threadId: "t1" }],
      latestHistoryId: "250",
    });
    await h.poller.start();
    // Let one scheduled tick happen.
    await new Promise((r) => setTimeout(r, 80));
    h.poller.stop();
    const callsAfterStop = h.pipeline.mock.calls.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(h.pipeline.mock.calls.length).toBe(callsAfterStop);
  });
});
