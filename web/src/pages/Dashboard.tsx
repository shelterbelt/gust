import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { fetchHealth, UnauthorizedError } from "../api/client.js";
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
  const { data, error, isPending } = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    refetchInterval: POLL_INTERVAL_MS,
    retry: false,
  });

  useEffect(() => {
    if (error instanceof UnauthorizedError) onUnauthorized();
  }, [error, onUnauthorized]);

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

  return (
    <div className="dash">
      <section className="dash-cards">
        <StatCard label="Worker" value={data.ok ? "Up" : "Down"} tone={data.ok ? "ok" : "bad"} />
        <StatCard label="Model version" value={String(data.modelVersion)} />
        <StatCard label="Notifications" value={data.notificationKind} />
        <StatCard
          label="Mode"
          value={data.dryRun ? "Dry run" : "Live"}
          tone={data.dryRun ? "warn" : "ok"}
        />
        <StatCard label="Last historyId" value={data.lastHistoryId ?? "—"} />
        <StatCard label="Last processed" value={formatTime(data.lastProcessedAt)} />
      </section>

      <section className="dash-activity">
        <h2>Recent activity</h2>
        {data.recentActivity.length === 0 ? (
          <p className="dash-msg">No classifications yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Message</th>
                <th>Proposed</th>
                <th>Applied</th>
              </tr>
            </thead>
            <tbody>
              {data.recentActivity.map((a) => (
                <tr key={`${a.messageId}-${a.at}`}>
                  <td>{formatTime(a.at)}</td>
                  <td>{a.messageId}</td>
                  <td>{a.proposed.join(", ") || "—"}</td>
                  <td>{a.applied.join(", ") || (a.dryRun ? "(dry run)" : "—")}</td>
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

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
