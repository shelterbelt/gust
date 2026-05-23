import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import {
  discardDeadletter,
  fetchDeadletter,
  retryDeadletter,
  UnauthorizedError,
  type DeadletterEntry,
} from "../api/client.js";
import "./Deadletter.css";

function defaultRedirect(): void {
  window.location.href = "/auth/login";
}

export interface DeadletterProps {
  onUnauthorized?: () => void;
}

export function Deadletter({ onUnauthorized = defaultRedirect }: DeadletterProps) {
  const qc = useQueryClient();
  const { data, error, isPending } = useQuery({
    queryKey: ["deadletter"],
    queryFn: fetchDeadletter,
    retry: false,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["deadletter"] });
  const retry = useMutation({ mutationFn: retryDeadletter, onSuccess: invalidate });
  const discard = useMutation({ mutationFn: discardDeadletter, onSuccess: invalidate });

  useEffect(() => {
    if (error instanceof UnauthorizedError) onUnauthorized();
  }, [error, onUnauthorized]);

  if (error instanceof UnauthorizedError) return <p className="msg">Redirecting to sign in…</p>;
  if (error) {
    return (
      <p className="msg error" role="alert">
        Failed to load the deadletter queue: {error.message}
      </p>
    );
  }
  if (isPending) return <p className="msg">Loading…</p>;

  if (data.length === 0) {
    return (
      <section>
        <h2>Deadletter queue</h2>
        <p className="msg">The deadletter queue is empty.</p>
      </section>
    );
  }

  const busy = retry.isPending || discard.isPending;

  return (
    <section>
      <h2>Deadletter queue ({data.length})</h2>
      <table className="dl-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Source</th>
            <th>Kind</th>
            <th>Reference</th>
            <th>Error</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {data.map((entry) => (
            <Row key={entry.id} entry={entry} busy={busy} onRetry={retry.mutate} onDiscard={discard.mutate} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Row({
  entry,
  busy,
  onRetry,
  onDiscard,
}: {
  entry: DeadletterEntry;
  busy: boolean;
  onRetry: (ids: string[]) => void;
  onDiscard: (ids: string[]) => void;
}) {
  const reference = entry.gmailMessageId ?? (entry.historyId ? `historyId ${entry.historyId}` : "—");
  return (
    <tr>
      <td>{new Date(entry.at).toLocaleString()}</td>
      <td>{entry.source}</td>
      <td>{entry.kind}</td>
      <td>{reference}</td>
      <td className="dl-err">{entry.error}</td>
      <td className="dl-actions">
        <button
          type="button"
          disabled={!entry.retryable || busy}
          title={entry.retryable ? undefined : "This entry cannot be replayed"}
          onClick={() => onRetry([entry.id])}
        >
          Retry
        </button>
        <button type="button" disabled={busy} onClick={() => onDiscard([entry.id])}>
          Discard
        </button>
      </td>
    </tr>
  );
}
