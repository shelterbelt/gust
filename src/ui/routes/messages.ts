/**
 * Gmail message search for the Reviewed Mail picker (guarded).
 *
 *   GET /api/messages/search?q=<gmail-query>&max=20
 *     → { results: PickerResult[] }
 *
 * Runs a live Gmail search, then fetches metadata (subject/sender/date) for each
 * hit and flags whether the message is already in the assessment store. Fan-out
 * is bounded (max ≤ MAX_RESULTS) since each hit costs a metadata GET. The
 * operator assesses a picked message via the existing POST /api/reclassify.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import { getHeader } from "../../features/headers.js";
import type { GmailClient } from "../../gmail/client.js";
import type { AssessmentStore } from "../assessments/store.js";

const DEFAULT_RESULTS = 20;
const MAX_RESULTS = 50;
/** How many metadata fetches to run at once — bounds the Gmail API burst. */
const FETCH_CONCURRENCY = 8;

export interface MessagesDeps {
  readonly gmail: Pick<GmailClient, "searchMessages" | "getMessage">;
  readonly store: Pick<AssessmentStore, "hasMessage">;
}

export interface PickerResult {
  readonly messageId: string;
  readonly threadId: string;
  readonly subject?: string;
  readonly sender?: string;
  readonly date?: string;
  readonly assessed: boolean;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function registerMessagesRoutes(
  app: FastifyInstance,
  deps: MessagesDeps,
  guard: preHandlerHookHandler,
): void {
  app.get<{ Querystring: { q?: string; max?: string } }>(
    "/api/messages/search",
    { preHandler: guard },
    async (req) => {
      const q = (req.query.q ?? "").trim();
      if (q === "") return { results: [] as PickerResult[] };

      const requested = Number(req.query.max);
      const max = clamp(Number.isFinite(requested) ? requested : DEFAULT_RESULTS, 1, MAX_RESULTS);

      const refs = await deps.gmail.searchMessages(q, max);

      // Fetch metadata in bounded batches so a large result set doesn't burst
      // the Gmail per-user rate limit. A failed metadata fetch still yields a
      // result (id/threadId/assessed) so the operator can assess the message.
      const toResult = async (ref: { id: string; threadId: string }): Promise<PickerResult> => {
        const assessed = deps.store.hasMessage(ref.id);
        try {
          const msg = await deps.gmail.getMessage(ref.id, "metadata");
          const headers = msg.payload?.headers;
          return {
            messageId: ref.id,
            threadId: ref.threadId,
            subject: getHeader(headers, "Subject"),
            sender: getHeader(headers, "From"),
            date: msg.internalDate,
            assessed,
          };
        } catch {
          return { messageId: ref.id, threadId: ref.threadId, assessed };
        }
      };

      const results: PickerResult[] = [];
      for (let i = 0; i < refs.length; i += FETCH_CONCURRENCY) {
        const batch = refs.slice(i, i + FETCH_CONCURRENCY);
        results.push(...(await Promise.all(batch.map(toResult))));
      }
      return { results };
    },
  );
}
