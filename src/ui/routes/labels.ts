/**
 * GET /api/labels (guarded) — { labelId, labelName } pairs for the label set the
 * model can apply, used to render human-readable label names (and the Reviewed
 * Mail filter) in place of opaque Gmail label IDs.
 *
 * Display names come from Gmail (users.labels.list), not the model: the model
 * artifact stores the Gmail label *id* as its `name`, so a user label reads as
 * "Label_111" without this resolution.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

export interface LabelOption {
  readonly labelId: string;
  readonly labelName: string;
}

export interface LabelsDeps {
  readonly listLabels: () => Promise<LabelOption[]>;
}

export function registerLabelsRoutes(
  app: FastifyInstance,
  deps: LabelsDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/labels", { preHandler: guard }, async () => ({ labels: await deps.listLabels() }));
}
