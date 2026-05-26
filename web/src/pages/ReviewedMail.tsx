import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  fetchAssessments,
  fetchLabels,
  reclassify,
  searchMessages,
  UnauthorizedError,
  type AssessmentQuery,
  type AssessmentSource,
  type AssessmentSummary,
} from "../api/client.js";
import { formatEpoch, formatTime } from "./format.js";
import { DetailDrawer } from "./ReviewedMail.detail.js";
import "./ReviewedMail.css";

const PAGE_SIZE = 50;

function defaultRedirect(): void {
  window.location.href = "/auth/login";
}

export interface ReviewedMailProps {
  onUnauthorized?: () => void;
}

type View = "history" | "gmail";

/**
 * Every email the system has assessed. Two sub-views share a detail drawer:
 *   - History    — search the durable store (`/api/assessments`).
 *   - Find in Gmail — live Gmail search (`/api/messages/search`) to assess any
 *                     message on demand (via the existing reclassify endpoint).
 */
export function ReviewedMail({ onUnauthorized = defaultRedirect }: ReviewedMailProps) {
  const [view, setView] = useState<View>("history");
  const [selected, setSelected] = useState<string | null>(null);

  return (
    <section className="rm">
      <h2>Reviewed mail</h2>

      <div className="rm-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === "history"}
          className={view === "history" ? "active" : undefined}
          onClick={() => setView("history")}
        >
          History
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "gmail"}
          className={view === "gmail" ? "active" : undefined}
          onClick={() => setView("gmail")}
        >
          Find in Gmail
        </button>
      </div>

      {view === "history" ? (
        <HistoryView onUnauthorized={onUnauthorized} onSelect={setSelected} />
      ) : (
        <FindInGmail onUnauthorized={onUnauthorized} onSelect={setSelected} />
      )}

      {selected && <DetailDrawer messageId={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

interface SubViewProps {
  onUnauthorized: () => void;
  onSelect: (messageId: string) => void;
}

function HistoryView({ onUnauthorized, onSelect }: SubViewProps) {
  const [qInput, setQInput] = useState("");
  const [source, setSource] = useState<AssessmentSource | "">("");
  const [mode, setMode] = useState<"" | "dry" | "live">("");
  const [label, setLabel] = useState("");
  const [query, setQuery] = useState<AssessmentQuery>({});

  const labelsQ = useQuery({
    queryKey: ["labels"],
    queryFn: fetchLabels,
    retry: false,
    staleTime: 5 * 60 * 1000,
  });
  const labelOptions = labelsQ.data ?? [];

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
      label: label || undefined,
    });
  }

  const entries: AssessmentSummary[] = data?.pages.flatMap((p) => p.entries) ?? [];
  const labelNames = new Map(labelOptions.map((l) => [l.labelId, l.labelName]));

  return (
    <>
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
        <select aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value)}>
          <option value="">All labels</option>
          {labelOptions.map((l) => (
            <option key={l.labelId} value={l.labelId}>
              {l.labelName}
            </option>
          ))}
        </select>
        <button type="submit">Search</button>
      </form>

      {error && !(error instanceof UnauthorizedError) && (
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
                <Row
                  key={e.id}
                  entry={e}
                  labelNames={labelNames}
                  onSelect={() => onSelect(e.messageId)}
                />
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
    </>
  );
}

function Row({
  entry,
  labelNames,
  onSelect,
}: {
  entry: AssessmentSummary;
  labelNames: Map<string, string>;
  onSelect: () => void;
}) {
  return (
    <tr>
      <td>{formatTime(entry.assessedAt)}</td>
      <td>{entry.senderName ?? entry.sender ?? "—"}</td>
      <td>{entry.subject ?? "—"}</td>
      <td>
        <Chips ids={entry.proposed} labelNames={labelNames} />
      </td>
      <td>
        <Chips ids={entry.applied} labelNames={labelNames} dryRun={entry.dryRun} />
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

function FindInGmail({ onUnauthorized, onSelect }: SubViewProps) {
  const qc = useQueryClient();
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState("");

  const { data, error, isFetching } = useQuery({
    queryKey: ["messages-search", submitted],
    queryFn: () => searchMessages(submitted),
    enabled: submitted !== "",
    retry: false,
  });

  const assess = useMutation({
    mutationFn: (messageId: string) => reclassify([messageId]),
    onSuccess: (_result, messageId) => {
      void qc.invalidateQueries({ queryKey: ["messages-search"] });
      void qc.invalidateQueries({ queryKey: ["assessments"] });
      onSelect(messageId);
    },
  });

  useEffect(() => {
    if (error instanceof UnauthorizedError) onUnauthorized();
  }, [error, onUnauthorized]);

  const results = data ?? [];

  return (
    <>
      <form
        className="rm-filters"
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(input.trim());
        }}
      >
        <input
          type="search"
          aria-label="Gmail search query"
          placeholder="Gmail search, e.g. from:acme newer_than:7d"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button type="submit">Search</button>
      </form>

      {error && !(error instanceof UnauthorizedError) && (
        <p className="msg error" role="alert">
          Search failed: {error.message}
        </p>
      )}
      {assess.error && (
        <p className="msg error" role="alert">
          Assess failed: {assess.error.message}
        </p>
      )}
      {submitted !== "" && !isFetching && results.length === 0 && (
        <p className="msg">No messages match.</p>
      )}

      {results.length > 0 && (
        <table className="rm-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Sender</th>
              <th>Subject</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {results.map((r) => {
              const pending = assess.isPending && assess.variables === r.messageId;
              return (
                <tr key={r.messageId}>
                  <td>{r.date ? formatEpoch(r.date) : "—"}</td>
                  <td>{r.sender ?? "—"}</td>
                  <td>{r.subject ?? "—"}</td>
                  <td>
                    {r.assessed ? (
                      <span className="rm-badge rm-live">assessed ✓</span>
                    ) : (
                      <span className="rm-muted">—</span>
                    )}
                  </td>
                  <td className="rm-row-actions">
                    {r.assessed && (
                      <button
                        type="button"
                        className="rm-link"
                        onClick={() => onSelect(r.messageId)}
                      >
                        View
                      </button>
                    )}
                    <button type="button" disabled={pending} onClick={() => assess.mutate(r.messageId)}>
                      {pending ? "Assessing…" : "Assess"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

function Chips({
  ids,
  labelNames,
  dryRun,
}: {
  ids: string[];
  labelNames: Map<string, string>;
  dryRun?: boolean;
}) {
  if (ids.length === 0) return <span className="rm-muted">{dryRun ? "(dry run)" : "—"}</span>;
  return (
    <span className="rm-chips">
      {ids.map((id) => (
        <span key={id} className="rm-chip" title={id}>
          {labelNames.get(id) ?? id}
        </span>
      ))}
    </span>
  );
}
