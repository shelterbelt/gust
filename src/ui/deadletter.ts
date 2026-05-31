/**
 * Read + mutate the worker's deadletter log (`<state>/deadletter.jsonl`) for
 * the ops UI: list failed messages, retry them, discard them.
 *
 * The log is append-only and not uniform — two writers, two shapes:
 *   - Poller   (src/poll/poller.ts):   { ts, messageId, kind, error }
 *       `messageId` is a Gmail message id → retry via runPipeline.
 *   - Pub/Sub  (src/pubsub/worker.ts):  { ts, msgId, kind, error, payload }
 *       `msgId` is a Pub/Sub id; `payload` is the base64 notification. A
 *       `permanent` entry can be replayed (decode → historyId → reprocess);
 *       an `invalid_payload` entry cannot (the payload is garbage).
 *
 * `list()` normalizes both into a `DeadletterEntry` carrying enough to retry.
 * `remove()` rewrites the file (temp + rename) dropping entries by id; the
 * worker only ever appends, so on a single replica there is no concurrent
 * writer to the same region.
 */
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

export interface DeadletterEntry {
  /** Stable id derived from the raw line; used to target retry/discard. */
  readonly id: string;
  readonly at: string;
  readonly source: "pubsub" | "poll" | "unknown";
  readonly kind: string;
  /** Set for poller entries — retry via runPipeline. */
  readonly gmailMessageId?: string;
  /** Set for pubsub `permanent` entries — retry by replaying the notification. */
  readonly historyId?: string;
  readonly error: string;
  readonly retryable: boolean;
}

interface RawPubsub {
  ts?: string;
  msgId?: string;
  kind?: string;
  error?: string;
  payload?: string;
}
interface RawPoll {
  ts?: string;
  messageId?: string;
  kind?: string;
  error?: string;
}

function lineId(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function decodeHistoryId(payload: string | undefined): string | undefined {
  if (!payload) return undefined;
  try {
    const obj = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as {
      historyId?: string | number;
    };
    return obj.historyId === undefined ? undefined : String(obj.historyId);
  } catch {
    return undefined;
  }
}

function parseLine(raw: string): DeadletterEntry | null {
  let obj: RawPubsub & RawPoll;
  try {
    obj = JSON.parse(raw) as RawPubsub & RawPoll;
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;

  const base = {
    id: lineId(raw),
    at: obj.ts ?? "",
    kind: obj.kind ?? "unknown",
    error: obj.error ?? "",
  };

  // Poller entry: carries a Gmail message id.
  if (typeof obj.messageId === "string") {
    return { ...base, source: "poll", gmailMessageId: obj.messageId, retryable: true };
  }

  // Pub/Sub entry: carries a Pub/Sub id + a notification payload.
  if (typeof obj.msgId === "string") {
    const historyId = decodeHistoryId(obj.payload);
    const retryable = base.kind === "permanent" && historyId !== undefined;
    return { ...base, source: "pubsub", historyId, retryable };
  }

  return { ...base, source: "unknown", retryable: false };
}

export class DeadletterStore {
  constructor(private readonly path: string) {}

  private async rawLines(): Promise<string[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return text.split("\n").filter((l) => l.trim() !== "");
  }

  async list(): Promise<DeadletterEntry[]> {
    const entries: DeadletterEntry[] = [];
    for (const line of await this.rawLines()) {
      const parsed = parseLine(line);
      if (parsed) entries.push(parsed);
    }
    return entries;
  }

  /** Rewrite the log without the given entry ids. Returns how many were removed. */
  async remove(ids: readonly string[]): Promise<number> {
    const drop = new Set(ids);
    const kept: string[] = [];
    let removed = 0;
    for (const line of await this.rawLines()) {
      if (drop.has(lineId(line))) removed += 1;
      else kept.push(line);
    }
    if (removed === 0) return 0;

    const tmp = `${this.path}.tmp`;
    const body = kept.length > 0 ? kept.join("\n") + "\n" : "";
    await writeFile(tmp, body);
    await rename(tmp, this.path);
    return removed;
  }
}
