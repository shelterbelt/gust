/**
 * Deadletter inspection + recovery routes (guarded).
 *
 *   GET  /api/deadletter          → normalized entries (no raw payloads)
 *   POST /api/deadletter/retry    → replay entries; remove the ones that succeed
 *   POST /api/deadletter/discard  → drop entries unconditionally
 *
 * Retry dispatches on entry type (see DeadletterStore): a poller entry replays
 * via `retryGmailMessage` (runPipeline), a pubsub `permanent` entry replays via
 * `retryNotification` (processNotification); non-retryable entries (e.g.
 * invalid_payload) are reported back untouched so the UI offers only Discard.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { DeadletterEntry, DeadletterStore } from "../deadletter.js";

export interface DeadletterDeps {
  readonly store: Pick<DeadletterStore, "list" | "remove">;
  /** Retry a poller entry — typically runPipeline(messageId). */
  readonly retryGmailMessage: (messageId: string) => Promise<void>;
  /** Retry a pubsub notification entry — typically replay processNotification(historyId). */
  readonly retryNotification: (historyId: string) => Promise<void>;
}

export interface RetryOutcome {
  readonly id: string;
  readonly status: "retried" | "not_retryable" | "failed";
  readonly error?: string;
}

export function registerDeadletterRoutes(
  app: FastifyInstance,
  deps: DeadletterDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/deadletter", { preHandler: guard }, async () => ({
    entries: await deps.store.list(),
  }));

  app.post<{ Body: { ids?: string[] } }>(
    "/api/deadletter/retry",
    { preHandler: guard },
    async (req) => {
      const ids = new Set(req.body.ids ?? []);
      const entries = await deps.store.list();
      const outcomes: RetryOutcome[] = [];
      const succeeded: string[] = [];

      for (const entry of entries) {
        if (!ids.has(entry.id)) continue;
        const outcome = await retryOne(entry, deps);
        outcomes.push(outcome);
        if (outcome.status === "retried") succeeded.push(entry.id);
      }

      const removed = succeeded.length > 0 ? await deps.store.remove(succeeded) : 0;
      return { outcomes, removed };
    },
  );

  app.post<{ Body: { ids?: string[] } }>(
    "/api/deadletter/discard",
    { preHandler: guard },
    async (req) => {
      const removed = await deps.store.remove(req.body.ids ?? []);
      return { removed };
    },
  );
}

async function retryOne(entry: DeadletterEntry, deps: DeadletterDeps): Promise<RetryOutcome> {
  if (!entry.retryable) return { id: entry.id, status: "not_retryable" };
  try {
    if (entry.gmailMessageId !== undefined) {
      await deps.retryGmailMessage(entry.gmailMessageId);
    } else if (entry.historyId !== undefined) {
      await deps.retryNotification(entry.historyId);
    } else {
      return { id: entry.id, status: "not_retryable" };
    }
    return { id: entry.id, status: "retried" };
  } catch (err) {
    return { id: entry.id, status: "failed", error: (err as Error).message };
  }
}
