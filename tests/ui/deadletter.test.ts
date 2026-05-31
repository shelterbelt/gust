import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DeadletterStore } from "../../src/ui/deadletter.js";

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

// One line of each shape the writers produce.
const POLL_LINE = JSON.stringify({
  ts: "2026-05-22T00:00:00.000Z",
  messageId: "gmail-msg-1",
  kind: "permanent",
  error: "boom",
});
const PUBSUB_PERMANENT_LINE = JSON.stringify({
  ts: "2026-05-22T00:01:00.000Z",
  msgId: "pubsub-1",
  kind: "permanent",
  error: "history failed",
  payload: b64({ emailAddress: "owner@example.com", historyId: "999" }),
});
const PUBSUB_INVALID_LINE = JSON.stringify({
  ts: "2026-05-22T00:02:00.000Z",
  msgId: "pubsub-2",
  kind: "invalid_payload",
  error: "bad json",
  payload: "not-base64-json",
});

describe("DeadletterStore", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gst-dl-"));
    path = join(dir, "deadletter.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns [] when the file does not exist", async () => {
    expect(await new DeadletterStore(path).list()).toEqual([]);
  });

  it("normalizes a poller entry as a retryable Gmail message", async () => {
    writeFileSync(path, POLL_LINE + "\n");
    const [entry] = await new DeadletterStore(path).list();
    expect(entry).toMatchObject({
      source: "poll",
      kind: "permanent",
      gmailMessageId: "gmail-msg-1",
      retryable: true,
      error: "boom",
      at: "2026-05-22T00:00:00.000Z",
    });
    expect(entry!.historyId).toBeUndefined();
    expect(entry!.id).toBeTruthy();
  });

  it("normalizes a pubsub permanent entry as a retryable notification", async () => {
    writeFileSync(path, PUBSUB_PERMANENT_LINE + "\n");
    const [entry] = await new DeadletterStore(path).list();
    expect(entry).toMatchObject({
      source: "pubsub",
      kind: "permanent",
      historyId: "999",
      retryable: true,
    });
    expect(entry!.gmailMessageId).toBeUndefined();
  });

  it("marks pubsub invalid_payload entries as not retryable", async () => {
    writeFileSync(path, PUBSUB_INVALID_LINE + "\n");
    const [entry] = await new DeadletterStore(path).list();
    expect(entry).toMatchObject({ source: "pubsub", kind: "invalid_payload", retryable: false });
  });

  it("skips corrupt lines without failing", async () => {
    writeFileSync(path, `${POLL_LINE}\nnot json at all\n${PUBSUB_PERMANENT_LINE}\n`);
    const entries = await new DeadletterStore(path).list();
    expect(entries).toHaveLength(2);
  });

  it("assigns stable ids across reads", async () => {
    writeFileSync(path, `${POLL_LINE}\n${PUBSUB_PERMANENT_LINE}\n`);
    const store = new DeadletterStore(path);
    const a = await store.list();
    const b = await store.list();
    expect(a.map((e) => e.id)).toEqual(b.map((e) => e.id));
    expect(new Set(a.map((e) => e.id)).size).toBe(2); // distinct
  });

  it("remove() rewrites the file without the given ids and returns the count", async () => {
    writeFileSync(path, `${POLL_LINE}\n${PUBSUB_PERMANENT_LINE}\n${PUBSUB_INVALID_LINE}\n`);
    const store = new DeadletterStore(path);
    const before = await store.list();
    const targetId = before.find((e) => e.gmailMessageId === "gmail-msg-1")!.id;

    const removed = await store.remove([targetId]);
    expect(removed).toBe(1);

    const after = await store.list();
    expect(after).toHaveLength(2);
    expect(after.some((e) => e.gmailMessageId === "gmail-msg-1")).toBe(false);
    // Surviving lines remain valid JSONL.
    const raw = readFileSync(path, "utf8").trim().split("\n");
    expect(raw).toHaveLength(2);
    for (const line of raw) expect(() => JSON.parse(line)).not.toThrow();
  });
});
