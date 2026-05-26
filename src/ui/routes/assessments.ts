/**
 * Assessment-history read routes (guarded).
 *
 *   GET /api/assessments              → most-recent-first page + nextCursor
 *   GET /api/assessments/:messageId   → every assessment event for one message
 *                                       (newest-first, full detail incl. scores)
 *
 * List query params (all optional): limit, before (cursor), q (subject/sender
 * substring), label (labelId), source, dryRun. Parsing only — the store
 * (AssessmentStore.query) owns clamping, filtering, and cursor decoding.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { AssessmentSource, AssessmentStore } from "../assessments/store.js";

export interface AssessmentsDeps {
  readonly store: Pick<AssessmentStore, "query" | "historyForMessage">;
}

interface ListQuery {
  limit?: string;
  before?: string;
  q?: string;
  label?: string;
  source?: string;
  dryRun?: string;
}

function parseSource(value: string | undefined): AssessmentSource | undefined {
  return value === "poll" || value === "pubsub" || value === "reclassify" ? value : undefined;
}

function parseBool(value: string | undefined): boolean | undefined {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

export function registerAssessmentsRoutes(
  app: FastifyInstance,
  deps: AssessmentsDeps,
  guard: preHandlerHookHandler,
): void {
  app.get<{ Querystring: ListQuery }>(
    "/api/assessments",
    { preHandler: guard },
    async (req) => {
      const { limit, before, q, label, source, dryRun } = req.query;
      return deps.store.query({
        limit: limit !== undefined && limit !== "" ? Number(limit) : undefined,
        before: before || undefined,
        q: q || undefined,
        label: label || undefined,
        source: parseSource(source),
        dryRun: parseBool(dryRun),
      });
    },
  );

  app.get<{ Params: { messageId: string } }>(
    "/api/assessments/:messageId",
    { preHandler: guard },
    async (req) => ({ events: deps.store.historyForMessage(req.params.messageId) }),
  );
}
