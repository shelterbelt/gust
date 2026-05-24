/**
 * Training routes (guarded), split by capability so each mounts independently:
 *
 *   Control (needs in-cluster k8s + a trainer CronJob):
 *     POST /api/training/run     → trigger a retrain (409 if one is active)
 *     GET  /api/training/status  → recent runs
 *   Eval display (needs only an eval artifact URI, gs:// or s3://):
 *     GET  /api/training/eval    → latest eval metrics (or null)
 *
 * The split matters for the AWS+Suga deployment: the Suga worker shows eval
 * metrics read from S3 while training runs elsewhere (an EKS CronJob), so it
 * mounts the eval route without the k8s trigger. See main.ts for the gating.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { EvalMetrics } from "../training/eval.js";
import type { TrainerControl } from "../training/trainerControl.js";

export interface TrainingControlDeps {
  readonly control: TrainerControl;
}

export interface EvalDeps {
  readonly readEval: () => Promise<EvalMetrics | null>;
}

export function registerTrainingControlRoutes(
  app: FastifyInstance,
  deps: TrainingControlDeps,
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
