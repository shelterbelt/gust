import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { fetchHealth, reclassify, registerWatch, UnauthorizedError } from "../api/client.js";
import "./Operations.css";

/** Split a free-text field into message ids on whitespace/commas. */
function parseIds(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function defaultRedirect(): void {
  window.location.href = "/auth/login";
}

export interface OperationsProps {
  onUnauthorized?: () => void;
}

export function Operations({ onUnauthorized = defaultRedirect }: OperationsProps) {
  const [idsText, setIdsText] = useState("");
  const reclassifyM = useMutation({ mutationFn: reclassify });
  const watchM = useMutation({ mutationFn: registerWatch });

  // The Gmail watch is Pub/Sub-only (POST /api/watch 409s in poll mode), so the
  // card is gated on the live notification mode. We show it only once health
  // positively reports pubsub — unknown/poll/loading keeps it hidden.
  const { data: health, error: healthError } = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    retry: false,
  });
  useEffect(() => {
    if (healthError instanceof UnauthorizedError) onUnauthorized();
  }, [healthError, onUnauthorized]);
  const isPubsub = health?.notificationKind === "pubsub";

  const ids = parseIds(idsText);

  return (
    <div className="ops">
      <section className="ops-card">
        <h2>Reclassify messages</h2>
        <p className="ops-hint">Re-run the pipeline on specific Gmail message ids.</p>
        <label htmlFor="ops-ids">Message ids (space- or comma-separated)</label>
        <textarea
          id="ops-ids"
          rows={3}
          value={idsText}
          onChange={(e) => setIdsText(e.target.value)}
          placeholder="18f2a… 18f2b…"
        />
        <button
          type="button"
          disabled={ids.length === 0 || reclassifyM.isPending}
          onClick={() => reclassifyM.mutate(ids)}
        >
          Reclassify {ids.length > 0 ? `(${ids.length})` : ""}
        </button>

        {reclassifyM.error && (
          <p className="ops-msg error" role="alert">
            Reclassify failed: {reclassifyM.error.message}
          </p>
        )}
        {reclassifyM.data && (
          <table className="ops-results">
            <thead>
              <tr>
                <th>Message</th>
                <th>Status</th>
                <th>Proposed</th>
                <th>Applied</th>
              </tr>
            </thead>
            <tbody>
              {reclassifyM.data.results.map((r) => (
                <tr key={r.messageId}>
                  <td>{r.messageId}</td>
                  <td>{r.status === "ok" ? "ok" : `error: ${r.error}`}</td>
                  <td>{(r.proposed ?? []).join(", ") || "—"}</td>
                  <td>{(r.applied ?? []).join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {isPubsub && (
        <section className="ops-card">
          <h2>Gmail watch</h2>
          <p className="ops-hint">Re-register the Pub/Sub watch (it expires ~weekly).</p>
          <button type="button" disabled={watchM.isPending} onClick={() => watchM.mutate()}>
            Register watch
          </button>

          {watchM.error && (
            <p className="ops-msg error" role="alert">
              Watch failed: {watchM.error.message}
            </p>
          )}
          {watchM.data && (
            <p className="ops-msg">
              Watch registered — historyId {watchM.data.historyId}, expires{" "}
              {formatExpiration(watchM.data.expiration)}.
            </p>
          )}
        </section>
      )}
    </div>
  );
}

function formatExpiration(value: string | number): string {
  const ms = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(ms) || ms <= 0) return String(value);
  return new Date(ms).toLocaleString();
}
