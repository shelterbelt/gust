import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import { HistoryStateStore } from "../../src/pubsub/state.js";
import { processNotification, type Logger } from "../../src/pubsub/worker.js";

const silentLogger: Logger = { info() {}, warn() {}, error() {} };

describe("processNotification", () => {
  let dir: string;
  let state: HistoryStateStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gst-pn-"));
    state = new HistoryStateStore(join(dir, "history.json"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists from the stored cursor, pipelines each message, and advances the cursor", async () => {
    await state.write({
      accountEmail: "you@example.com",
      lastHistoryId: "100",
      lastProcessedAt: "2026-05-22T00:00:00.000Z",
    });
    const seen: string[] = [];
    const gmail = {
      listAddedMessagesSince: async (since: string) => {
        expect(since).toBe("100");
        return [{ id: "m1" }, { id: "m2" }];
      },
    } as unknown as GmailClient;
    const pipeline = vi.fn(async (id: string) => {
      seen.push(id);
    });

    const result = await processNotification(
      { emailAddress: "you@example.com", historyId: "200" },
      { gmail, state, pipeline, watchedAccount: "you@example.com", logger: silentLogger },
    );

    expect(result).toEqual({ processed: 2 });
    expect(seen).toEqual(["m1", "m2"]);
    expect((await state.read())?.lastHistoryId).toBe("200");
  });

  it("falls back to the notification historyId when there is no cursor yet", async () => {
    const gmail = {
      listAddedMessagesSince: async (since: string) => {
        expect(since).toBe("55");
        return [];
      },
    } as unknown as GmailClient;

    const result = await processNotification(
      { emailAddress: "you@example.com", historyId: "55" },
      { gmail, state, pipeline: vi.fn(), watchedAccount: "you@example.com", logger: silentLogger },
    );
    expect(result).toEqual({ processed: 0 });
  });
});
