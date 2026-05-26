/**
 * GET /api/labels (guarded) — the label set the model can apply, as
 * { labelId, labelName } pairs, for populating the Reviewed Mail label filter.
 *
 * Sourced from the live model (the authoritative set), not from the assessment
 * rows, so the filter offers every taggable label even before any message has
 * been assessed with it.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

export interface LabelOption {
  readonly labelId: string;
  readonly labelName: string;
}

export interface LabelsDeps {
  readonly listLabels: () => LabelOption[];
}

export function registerLabelsRoutes(
  app: FastifyInstance,
  deps: LabelsDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/labels", { preHandler: guard }, async () => ({ labels: deps.listLabels() }));
}
