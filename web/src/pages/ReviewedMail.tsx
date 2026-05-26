import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  fetchAssessment,
  fetchAssessments,
  reclassify,
  UnauthorizedError,
  type AssessmentDetail,
  type AssessmentQuery,
  type AssessmentSource,
  type AssessmentSummary,
  type LabelScore,
} from "../api/client.js";
import "./ReviewedMail.css";

const PAGE_SIZE = 50;

function defaultRedirect(): void {
  window.location.href = "/auth/login";
}

export interface ReviewedMailProps {
  onUnauthorized?: () => void;
}

/**
 * History of every email the system has assessed, backed by the durable store
 * (`/api/assessments`). Searchable by subject/sender with source + mode
 * filters; pages forward via the cursor. (The Find-in-Gmail picker lands in T8.)
 */
export function ReviewedMail({ onUnauthorized = defaultRedirect }: ReviewedMailProps) {
  const [qInput, setQInput] = useState("");
  const [source, setSource] = useState<AssessmentSource | "">("");
  const [mode, setMode] = useState<"" | "dry" | "live">("");
  const [query, setQuery] = useState<AssessmentQuery>({});
  const [selected, setSelected] = useState<string | null>(null);

  const { data, error, isPending, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      queryKey: ["assessments", query],
      queryFn: ({ pageParam }) =>
        fetchAssessments({ ...query, before: pageParam, limit: PAGE_SIZE }),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: false,
    });

  useEffect(() => {
    if (error instanceof UnauthorizedError) onUnauthorized();
  }, [error, onUnauthorized]);

  function applyFilters(e: React.FormEvent): void {
    e.preventDefault();
    setQuery({
      q: qInput.trim() || undefined,
      source: source || undefined,
      dryRun: mode === "" ? undefined : mode === "dry",
    });
  }

  if (error instanceof UnauthorizedError) return <p className="msg">Redirecting to sign in…</p>;

  const entries: AssessmentSummary[] = data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <section className="rm">
      <h2>Reviewed mail</h2>

      <form className="rm-filters" onSubmit={applyFilters}>
        <input
          type="search"
          aria-label="Search subject or sender"
          placeholder="Search subject or sender…"
          value={qInput}
          onChange={(e) => setQInput(e.target.value)}
        />
        <select
          aria-label="Source"
          value={source}
          onChange={(e) => setSource(e.target.value as AssessmentSource | "")}
        >
          <option value="">All sources</option>
          <option value="poll">Poll</option>
          <option value="pubsub">Pub/Sub</option>
          <option value="reclassify">Reclassify</option>
        </select>
        <select
          aria-label="Mode"
          value={mode}
          onChange={(e) => setMode(e.target.value as "" | "dry" | "live")}
        >
          <option value="">All modes</option>
          <option value="dry">Dry run</option>
          <option value="live">Live</option>
        </select>
        <button type="submit">Search</button>
      </form>

      {error && (
        <p className="msg error" role="alert">
          Failed to load assessments: {error.message}
        </p>
      )}
      {isPending && <p className="msg">Loading…</p>}
      {!isPending && !error && entries.length === 0 && (
        <p className="msg">No assessments match.</p>
      )}

      {entries.length > 0 && (
        <>
          <table className="rm-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Sender</th>
                <th>Subject</th>
                <th>Proposed</th>
                <th>Applied</th>
                <th>Mode</th>
                <th>Model</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <Row key={e.id} entry={e} onSelect={() => setSelected(e.messageId)} />
              ))}
            </tbody>
          </table>

          {hasNextPage && (
            <button
              type="button"
              className="rm-more"
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}

      {selected && <DetailDrawer messageId={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

function Row({ entry, onSelect }: { entry: AssessmentSummary; onSelect: () => void }) {
  return (
    <tr>
      <td>{formatTime(entry.assessedAt)}</td>
      <td>{entry.senderName ?? entry.sender ?? "—"}</td>
      <td>{entry.subject ?? "—"}</td>
      <td>
        <Chips ids={entry.proposed} />
      </td>
      <td>
        <Chips ids={entry.applied} dryRun={entry.dryRun} />
      </td>
      <td>
        <span className={`rm-badge ${entry.dryRun ? "rm-dry" : "rm-live"}`}>
          {entry.dryRun ? "dry run" : "live"}
        </span>
      </td>
      <td>{entry.modelVersion}</td>
      <td>
        <button type="button" className="rm-link" onClick={onSelect}>
          Details
        </button>
      </td>
    </tr>
  );
}

/**
 * Side panel showing every assessment event for one message: the apply decision
 * plus a per-label score bar with the decision threshold marked. "Re-assess"
 * re-runs the live pipeline (recording a fresh event) and refetches.
 */
function DetailDrawer({ messageId, onClose }: { messageId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const { data, error, isPending } = useQuery({
    queryKey: ["assessment", messageId],
    queryFn: () => fetchAssessment(messageId),
    retry: false,
  });
  const reassess = useMutation({
    mutationFn: () => reclassify([messageId]),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["assessment", messageId] });
      void qc.invalidateQueries({ queryKey: ["assessments"] });
    },
  });

  return (
    <aside className="rm-drawer" role="dialog" aria-label="Assessment detail">
      <header className="rm-drawer-head">
        <h3>Assessment</h3>
        <div className="rm-drawer-actions">
          <button type="button" disabled={reassess.isPending} onClick={() => reassess.mutate()}>
            {reassess.isPending ? "Re-assessing…" : "Re-assess"}
          </button>
          <button type="button" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
      </header>

      {reassess.error && (
        <p className="msg error" role="alert">
          Re-assess failed: {reassess.error.message}
        </p>
      )}
      {isPending && <p className="msg">Loading…</p>}
      {error && (
        <p className="msg error" role="alert">
          Failed to load assessment: {error.message}
        </p>
      )}
      {data?.length === 0 && <p className="msg">No assessment events for this message.</p>}

      {data?.map((event) => <EventBlock key={event.id} event={event} />)}
    </aside>
  );
}

function EventBlock({ event }: { event: AssessmentDetail }) {
  const scores = [...event.scores].sort((a, b) => b.score - a.score);
  return (
    <div className="rm-event">
      <div className="rm-event-meta">
        <span>{formatTime(event.assessedAt)}</span>
        <span className="rm-muted">{event.source}</span>
        <span className={`rm-badge ${event.dryRun ? "rm-dry" : "rm-live"}`}>
          {event.dryRun ? "dry run" : "live"}
        </span>
        <span className="rm-muted">model v{event.modelVersion}</span>
      </div>
      {event.subject && <p className="rm-event-subject">{event.subject}</p>}
      <div className="rm-scores">
        {scores.map((s) => (
          <ScoreBar key={s.labelId} score={s} />
        ))}
      </div>
    </div>
  );
}

function ScoreBar({ score }: { score: LabelScore }) {
  const pct = clampPct(score.score);
  const thresholdPct = clampPct(score.threshold);
  return (
    <div className="rm-score">
      <div className="rm-score-head">
        <span className="rm-score-name">{score.labelName}</span>
        <span className="rm-score-val">{score.score.toFixed(2)}</span>
      </div>
      <div className="rm-track">
        <div
          className={`rm-fill ${score.applied ? "rm-fill-applied" : ""}`}
          style={{ width: `${pct}%` }}
        />
        <div
          className="rm-threshold"
          style={{ left: `${thresholdPct}%` }}
          title={`threshold ${score.threshold.toFixed(2)}`}
        />
      </div>
    </div>
  );
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(1, n)) * 100;
}

function Chips({ ids, dryRun }: { ids: string[]; dryRun?: boolean }) {
  if (ids.length === 0) return <span className="rm-muted">{dryRun ? "(dry run)" : "—"}</span>;
  return (
    <span className="rm-chips">
      {ids.map((id) => (
        <span key={id} className="rm-chip">
          {id}
        </span>
      ))}
    </span>
  );
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
