/**
 * GET /api/health — the dashboard's data source.
 *
 * Extends the worker's existing `HealthSnapshot` (model version, cursor lag)
 * with UI-relevant runtime facts (notification mode, dryRun) and the recent
 * classification activity. Guarded by the session preHandler passed in, so the
 * route module stays decoupled from the auth config.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { HealthSnapshot } from "../../server.js";
import type { ActivityBuffer } from "../activity.js";

export interface UiHealthDeps {
  /** Reuses the worker's HealthProvider.snapshot. */
  readonly snapshot: () => Promise<HealthSnapshot>;
  readonly notificationKind: "pubsub" | "poll";
  /** Read per request so the dashboard reflects a runtime dryRun toggle. */
  readonly dryRun: () => boolean;
  readonly activity: Pick<ActivityBuffer, "recent">;
}

/** Number of recent activity entries returned to the dashboard. */
const RECENT_ACTIVITY_LIMIT = 50;

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: UiHealthDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/health", { preHandler: guard }, async () => {
    const snapshot = await deps.snapshot();
    return {
      ...snapshot,
      notificationKind: deps.notificationKind,
      dryRun: deps.dryRun(),
      recentActivity: deps.activity.recent(RECENT_ACTIVITY_LIMIT),
    };
  });
}
