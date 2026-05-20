/**
 * Polling alternative to the Pub/Sub worker.
 *
 * On a fixed interval, calls users.history.list to find new message refs
 * since the persisted cursor, invokes the pipeline callback on each, and
 * advances the cursor to the latest historyId Gmail returned.
 *
 * Trade-offs vs Pub/Sub pull: no GCP infrastructure beyond the OAuth
 * client (great for AWS / homelab hosts), latency = poll interval.
 *
 * Same SPEC boundaries as the Pub/Sub worker:
 *   - the pipeline must be idempotent (additive-only label application
 *     already is, per T16);
 *   - a permanent per-message failure logs + skips that message rather
 *     than blocking the cursor.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { GmailClient } from "../gmail/client.js";
import type { HistoryStateStore } from "../pubsub/state.js";
import { PermanentError, type Logger } from "../pubsub/worker.js";

export interface PollerDeps {
  readonly gmail: GmailClient;
  readonly state: HistoryStateStore;
  readonly pipeline: (messageId: string) => Promise<void>;
  readonly watchedAccount: string;
  readonly intervalMs: number;
  readonly deadletterPath: string;
  readonly logger: Logger;
  readonly now?: () => Date;
}

export class Poller {
  private readonly now: () => Date;
  private timer?: NodeJS.Timeout;
  private inFlight = false;
  private stopped = false;

  constructor(private readonly deps: PollerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Seed the cursor from gmail.getProfile() if no state exists, then
   * start the polling loop. Returns once seeding completes; the polling
   * itself happens asynchronously on a timer.
   */
  async start(): Promise<void> {
    const existing = await this.deps.state.read();
    if (!existing) {
      const profile = await this.deps.gmail.getProfile();
      await this.deps.state.write({
        accountEmail: this.deps.watchedAccount,
        lastHistoryId: profile.historyId,
        lastProcessedAt: this.now().toISOString(),
      });
      this.deps.logger.info(
        { historyId: profile.historyId },
        "seeded poller cursor from gmail.getProfile",
      );
    }
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Exposed for tests + manual triggering. */
  async pollOnce(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const state = await this.deps.state.read();
      if (!state) {
        this.deps.logger.warn({}, "poller has no state; skipping cycle");
        return;
      }
      const { messages, latestHistoryId } = await this.deps.gmail.listHistorySince(
        state.lastHistoryId,
      );
      if (messages.length > 0) {
        this.deps.logger.info(
          { startHistoryId: state.lastHistoryId, newCount: messages.length },
          "poll: new messages",
        );
      }
      for (const ref of messages) {
        try {
          await this.deps.pipeline(ref.id);
        } catch (err) {
          if (err instanceof PermanentError) {
            await this.deadletter(ref.id, "permanent", err);
          } else {
            this.deps.logger.warn(
              { messageId: ref.id, err: (err as Error).message },
              "poll: pipeline transient failure; skipping (will not retry until cursor lags)",
            );
          }
        }
      }
      await this.deps.state.write({
        accountEmail: this.deps.watchedAccount,
        lastHistoryId: latestHistoryId,
        lastProcessedAt: this.now().toISOString(),
      });
    } catch (err) {
      this.deps.logger.warn(
        { err: (err as Error).message },
        "poll cycle failed; will retry next interval",
      );
    } finally {
      this.inFlight = false;
    }
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      await this.pollOnce();
      this.scheduleNext();
    }, this.deps.intervalMs);
  }

  private async deadletter(messageId: string, kind: string, err: unknown): Promise<void> {
    const entry = {
      ts: this.now().toISOString(),
      messageId,
      kind,
      error: err instanceof Error ? err.message : String(err),
    };
    try {
      await mkdir(dirname(this.deps.deadletterPath), { recursive: true });
      await appendFile(this.deps.deadletterPath, JSON.stringify(entry) + "\n");
    } catch (writeErr) {
      this.deps.logger.error(
        { err: (writeErr as Error).message, messageId },
        "failed to append to deadletter log",
      );
    }
    this.deps.logger.warn(entry, "deadlettered message");
  }
}
