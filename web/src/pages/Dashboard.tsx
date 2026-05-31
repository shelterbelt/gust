import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import {
  fetchAssessments,
  fetchHealth,
  fetchLabels,
  setDryRun,
  UnauthorizedError,
} from "../api/client.js";
import "./Dashboard.css";

const POLL_INTERVAL_MS = 5000;

function defaultRedirect(): void {
  window.location.href = "/auth/login";
}

export interface DashboardProps {
  /** Called on a 401. Defaults to redirecting to /auth/login (injectable for tests). */
  onUnauthorized?: () => void;
}

export function Dashboard({ onUnauthorized = defaultRedirect }: DashboardProps) {
  const qc = useQueryClient();
  const { data, error, isPending } = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    refetchInterval: POLL_INTERVAL_MS,
    retry: false,
  });
  const dryRunM = useMutation({
    mutationFn: setDryRun,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["health"] }),
  });
  // Recent activity now reads the durable assessment store (survives restarts),
  // not the in-memory health snapshot.
  const activityQ = useQuery({
    queryKey: ["assessments", { limit: 50 }],
    queryFn: () => fetchAssessments({ limit: 50 }),
    refetchInterval: POLL_INTERVAL_MS,
    retry: false,
  });
  // Label id → name, for showing readable labels in the activity table.
  const labelsQ = useQuery({
    queryKey: ["labels"],
    queryFn: fetchLabels,
    retry: false,
    staleTime: 5 * 60 * 1000,
  });

  useEffect(() => {
    if (error instanceof UnauthorizedError || activityQ.error instanceof UnauthorizedError) {
      onUnauthorized();
    }
  }, [error, activityQ.error, onUnauthorized]);

  if (error instanceof UnauthorizedError) {
    return <p className="dash-msg">Redirecting to sign in…</p>;
  }
  if (error) {
    return (
      <p className="dash-msg dash-error" role="alert">
        Failed to load worker health: {error.message}
      </p>
    );
  }
  if (isPending) {
    return <p className="dash-msg">Loading…</p>;
  }

  const activity = activityQ.data?.entries ?? [];
  const labelNames = new Map((labelsQ.data ?? []).map((l) => [l.labelId, l.labelName]));
  const labelText = (ids: string[]): string =>
    ids.map((id) => labelNames.get(id) ?? id).join(", ");

  return (
    <div className="dash">
      <section className="dash-cards">
        <StatCard label="Worker" value={data.ok ? "Up" : "Down"} tone={data.ok ? "ok" : "bad"} />
        <StatCard label="Model version" value={String(data.modelVersion)} />
        <StatCard label="Notifications" value={data.notificationKind} />
        <ModeCard
          dryRun={data.dryRun}
          busy={dryRunM.isPending}
          onToggle={() => {
            const next = !data.dryRun;
            // Switching to Live starts applying real labels — confirm first.
            if (!next && !window.confirm("Switch to LIVE? Real labels will be applied to incoming mail.")) {
              return;
            }
            dryRunM.mutate(next);
          }}
        />
        <StatCard label="Last historyId" value={data.lastHistoryId ?? "—"} />
        <StatCard label="Last processed" value={formatTime(data.lastProcessedAt)} />
      </section>

      <section className="dash-activity">
        <h2>Recent activity</h2>
        {activityQ.error && !(activityQ.error instanceof UnauthorizedError) ? (
          <p className="dash-msg dash-error" role="alert">
            Failed to load recent activity: {activityQ.error.message}
          </p>
        ) : activity.length === 0 ? (
          <p className="dash-msg">No classifications yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>From</th>
                <th>Subject</th>
                <th>Proposed</th>
                <th>Applied</th>
              </tr>
            </thead>
            <tbody>
              {activity.map((a) => (
                <tr key={a.id}>
                  <td>{formatTime(a.assessedAt)}</td>
                  <td>{a.senderName ?? a.sender ?? "—"}</td>
                  <td>{a.subject ?? a.messageId}</td>
                  <td>{labelText(a.proposed) || "—"}</td>
                  <td>{labelText(a.applied) || (a.dryRun ? "(dry run)" : "—")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function StatCard({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "bad";
}) {
  return (
    <div className={`stat-card${tone ? ` stat-${tone}` : ""}`}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

function ModeCard({
  dryRun,
  busy,
  onToggle,
}: {
  dryRun: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={`stat-card ${dryRun ? "stat-warn" : "stat-ok"}`}>
      <span className="stat-label">Mode</span>
      <span className="stat-value">{dryRun ? "Dry run" : "Live"}</span>
      <button type="button" className="mode-toggle" disabled={busy} onClick={onToggle}>
        {dryRun ? "Switch to Live" : "Switch to Dry run"}
      </button>
    </div>
  );
}

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
