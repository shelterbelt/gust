/**
 * Training control routes (guarded).
 *
 *   POST /api/training/run     → trigger a retrain (409 if one is already active)
 *   GET  /api/training/status  → recent runs
 *   GET  /api/training/eval    → latest eval metrics (or null)
 *
 * Only registered when training is configured (k8s + bucket); see main.ts. The
 * 409-when-active guard plus the UI confirmation keep accidental duplicate
 * retrains from piling up.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { EvalMetrics } from "../training/eval.js";
import type { TrainerControl } from "../training/trainerControl.js";

export interface TrainingDeps {
  readonly control: TrainerControl;
  readonly readEval: () => Promise<EvalMetrics | null>;
}

export function registerTrainingRoutes(
  app: FastifyInstance,
  deps: TrainingDeps,
  guard: preHandlerHookHandler,
): void {
  app.post("/api/training/run", { preHandler: guard }, async (_req, reply) => {
    const runs = await deps.control.listRuns(10);
    if (runs.some((r) => r.active)) {
      return reply.code(409).send({ error: "a training run is already active" });
    }
    return deps.control.createRun();
  });

  app.get("/api/training/status", { preHandler: guard }, async () => ({
    runs: await deps.control.listRuns(10),
  }));

  app.get("/api/training/eval", { preHandler: guard }, async () => ({
    eval: await deps.readEval(),
  }));
}
