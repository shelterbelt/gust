/**
 * Training-display routes (guarded). The worker only *displays* what the trainer
 * publishes to the artifacts bucket — there is no in-worker training trigger.
 *
 *   GET /api/training/eval          → latest eval metrics (or null)
 *   GET /api/training/runs          → recent run history (newest first)
 *   GET /api/training/runs/:id/log  → one run's full captured log
 *
 * Eval reads the promoted model's metrics; runs read the trainer's run history
 * (training/service/s3_history.py). Training itself runs in the standalone
 * trainer service (docs/trainer-service/).
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { EvalMetrics } from "../training/eval.js";
import type { TrainingRun } from "../training/runs.js";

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

export interface RunsDeps {
  readonly listRuns: () => Promise<TrainingRun[]>;
  readonly readRunLog: (id: string) => Promise<string | null>;
}

export function registerRunsRoutes(
  app: FastifyInstance,
  deps: RunsDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/training/runs", { preHandler: guard }, async () => ({
    runs: await deps.listRuns(),
  }));

  app.get<{ Params: { id: string } }>(
    "/api/training/runs/:id/log",
    { preHandler: guard },
    async (req, reply) => {
      const log = await deps.readRunLog(req.params.id);
      if (log === null) {
        reply.code(404);
        return { error: "run log not found" };
      }
      return { log };
    },
  );
}
