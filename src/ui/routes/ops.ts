/**
 * On-demand operations (guarded).
 *
 *   POST /api/reclassify { messageIds }  → re-run the pipeline per id
 *   POST /api/watch                       → (re)register the Gmail watch
 *
 * Both delegate to the worker's own logic — `reclassify` wraps runPipeline with
 * the live model, `registerWatch` reuses the watch CLI's registration — so the
 * UI never reimplements behavior. Watch is Pub/Sub-only; in poll mode there is
 * no watch to register (the poller fetches history directly), so it 409s.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { ApplyResult } from "../../pipeline/apply.js";

export interface WatchResult {
  readonly historyId: string;
  readonly expiration: string | number;
}

export interface OpsDeps {
  readonly notificationKind: "pubsub" | "poll";
  /** Re-run the pipeline for one message — typically runPipeline with the live model. */
  readonly reclassify: (messageId: string) => Promise<ApplyResult>;
  /** Register the Gmail watch — reuses the watch CLI. Required in pubsub mode. */
  readonly registerWatch?: () => Promise<WatchResult>;
}

export function registerOpsRoutes(
  app: FastifyInstance,
  deps: OpsDeps,
  guard: preHandlerHookHandler,
): void {
  app.post<{ Body: { messageIds?: string[] } }>(
    "/api/reclassify",
    { preHandler: guard },
    async (req) => {
      const ids = req.body.messageIds ?? [];
      const results = await Promise.all(
        ids.map(async (messageId) => {
          try {
            const r = await deps.reclassify(messageId);
            return {
              messageId,
              status: "ok" as const,
              proposed: r.proposed,
              applied: r.applied,
            };
          } catch (err) {
            return { messageId, status: "error" as const, error: (err as Error).message };
          }
        }),
      );
      return { results };
    },
  );

  app.post("/api/watch", { preHandler: guard }, async (_req, reply) => {
    if (deps.notificationKind !== "pubsub" || !deps.registerWatch) {
      return reply.code(409).send({
        error: "watch only applies in pubsub mode; polling fetches history directly",
      });
    }
    const result = await deps.registerWatch();
    return { historyId: result.historyId, expiration: result.expiration };
  });
}
