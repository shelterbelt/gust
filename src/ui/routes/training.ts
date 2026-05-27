/**
 * Eval-display route (guarded):
 *   GET /api/training/eval → latest eval metrics (or null)
 *
 * Reads the promoted model's metrics from an eval artifact URI (s3://). Training
 * itself runs in the standalone trainer service (docs/trainer-service/), which
 * publishes the model + eval artifacts; the worker only displays them — there is
 * no in-worker training trigger.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { EvalMetrics } from "../training/eval.js";

export interface EvalDeps {
  readonly readEval: () => Promise<EvalMetrics | null>;
}

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: EvalDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/training/eval", { preHandler: guard }, async () => ({
    eval: await deps.readEval(),
  }));
}
