/**
 * In-memory ring buffer of recent classification activity, surfaced on the
 * dashboard so the operator can see what the worker has been labeling without
 * tailing logs.
 *
 * Bounded and ephemeral by design: it holds the last N classifications in
 * process memory (lost on restart — durable history lives in the structured
 * logs). `main.ts` records one entry per processed message from the pipeline's
 * ApplyResult; the `/api/health` route reads `recent()`.
 */

export interface ActivityEntry {
  readonly messageId: string;
  readonly modelVersion: number;
  /** Labels whose score met threshold (from ApplyResult.proposed). */
  readonly proposed: readonly string[];
  /** Labels actually sent to Gmail (empty in dry-run). */
  readonly applied: readonly string[];
  readonly dryRun: boolean;
  /** ISO-8601 timestamp of when the message was processed. */
  readonly at: string;
}

const DEFAULT_CAPACITY = 200;

export class ActivityBuffer {
  private readonly entries: ActivityEntry[] = [];

  constructor(private readonly capacity: number = DEFAULT_CAPACITY) {}

  /** Append an entry, evicting the oldest once capacity is exceeded. */
  record(entry: ActivityEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  /** Most-recent-first, capped at `n` (default: all retained entries). */
  recent(n?: number): ActivityEntry[] {
    const reversed = [...this.entries].reverse();
    return n === undefined ? reversed : reversed.slice(0, n);
  }
}
