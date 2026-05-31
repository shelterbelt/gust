import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  fetchAssessment,
  fetchLabels,
  reclassify,
  type AssessmentDetail,
  type LabelScore,
} from "../api/client.js";
import { formatTime } from "./format.js";
import "./ReviewedMail.css";

const LABELS_STALE_MS = 5 * 60 * 1000;

/**
 * Side panel showing every assessment event for one message: the apply decision
 * plus a per-label score bar with the decision threshold marked. "Re-assess"
 * re-runs the live pipeline (recording a fresh event) and refetches.
 */
export function DetailDrawer({ messageId, onClose }: { messageId: string; onClose: () => void }) {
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
  const labelsQ = useQuery({
    queryKey: ["labels"],
    queryFn: fetchLabels,
    retry: false,
    staleTime: LABELS_STALE_MS,
  });
  const labelNames = new Map((labelsQ.data ?? []).map((l) => [l.labelId, l.labelName]));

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

      {data?.map((event) => (
        <EventBlock key={event.id} event={event} labelNames={labelNames} />
      ))}
    </aside>
  );
}

function EventBlock({
  event,
  labelNames,
}: {
  event: AssessmentDetail;
  labelNames: Map<string, string>;
}) {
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
          <ScoreBar key={s.labelId} score={s} name={labelNames.get(s.labelId) ?? s.labelName} />
        ))}
      </div>
    </div>
  );
}

function ScoreBar({ score, name }: { score: LabelScore; name: string }) {
  const pct = clampPct(score.score);
  const thresholdPct = clampPct(score.threshold);
  return (
    <div className="rm-score">
      <div className="rm-score-head">
        <span className="rm-score-name" title={score.labelId}>
          {name}
        </span>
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
