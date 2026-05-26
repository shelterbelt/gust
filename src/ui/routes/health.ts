/**
 * GET /api/health — the dashboard's data source.
 *
 * Extends the worker's existing `HealthSnapshot` (model version, cursor lag)
 * with UI-relevant runtime facts (notification mode, dryRun). Recent
 * classification activity is served separately by `/api/assessments` (durable,
 * survives restarts). Guarded by the session preHandler passed in, so the route
 * module stays decoupled from the auth config.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { HealthSnapshot } from "../../server.js";

export interface UiHealthDeps {
  /** Reuses the worker's HealthProvider.snapshot. */
  readonly snapshot: () => Promise<HealthSnapshot>;
  readonly notificationKind: "pubsub" | "poll";
  /** Read per request so the dashboard reflects a runtime dryRun toggle. */
  readonly dryRun: () => boolean;
}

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
    };
  });
}
