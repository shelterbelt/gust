/**
 * Assessment-history read routes (guarded).
 *
 *   GET /api/assessments  → most-recent-first page of summaries + nextCursor
 *
 * Query params (all optional): limit, before (cursor), q (subject/sender
 * substring), label (labelId), source, dryRun. Parsing only — the store
 * (AssessmentStore.query) owns clamping, filtering, and cursor decoding.
 *
 * The per-message detail route (GET /api/assessments/:messageId) lands with the
 * detail view (T6).
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { AssessmentSource, AssessmentStore } from "../assessments/store.js";

export interface AssessmentsDeps {
  readonly store: Pick<AssessmentStore, "query">;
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
}
