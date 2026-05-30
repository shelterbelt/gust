import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { fetchEval, fetchRunLog, fetchRuns } from "../api/client.js";
import { formatTime } from "./format.js";
import "./Training.css";

// The worker only *displays* what the trainer publishes to S3: the promoted
// model's eval metrics, and its run history (written on completion). Training
// itself — triggering runs — lives in the standalone trainer service and its own
// HUD; the worker has no training trigger.
export function Training() {
  const evalQ = useQuery({ queryKey: ["training", "eval"], queryFn: fetchEval, retry: false });
  const runsQ = useQuery({ queryKey: ["training", "runs"], queryFn: fetchRuns, retry: false });
  const [selected, setSelected] = useState<string | null>(null);

  const logQ = useQuery({
    queryKey: ["training", "run", selected, "log"],
    queryFn: () => fetchRunLog(selected as string),
    enabled: selected !== null,
    retry: false,
  });

  return (
    <div className="training">
      <section className="ops-card">
        <h3>Latest eval</h3>
        {evalQ.data ? (
          <dl className="eval-metrics">
            <div>
              <dt>Model version</dt>
              <dd>{evalQ.data.model_version ?? "—"}</dd>
            </div>
            <div>
              <dt>micro-F1</dt>
              <dd>{fmt(evalQ.data.micro_f1)}</dd>
            </div>
            <div>
              <dt>macro-F1</dt>
              <dd>{fmt(evalQ.data.macro_f1)}</dd>
            </div>
          </dl>
        ) : (
          <p className="msg">No eval metrics published yet.</p>
        )}
      </section>

      <section className="ops-card">
        <h3>Recent runs</h3>
        {runsQ.data && runsQ.data.length > 0 ? (
          <table className="runs-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Started</th>
                <th>Finished</th>
              </tr>
            </thead>
            <tbody>
              {runsQ.data.map((run) => (
                <tr key={run.id}>
                  <td>
                    <button
                      type="button"
                      className="run-link"
                      aria-expanded={selected === run.id}
                      onClick={() => setSelected(selected === run.id ? null : run.id)}
                    >
                      {run.operation} · {run.version}
                    </button>
                  </td>
                  <td>
                    <span className={`run-status run-status--${run.status}`}>{run.status}</span>
                  </td>
                  <td>{formatTime(run.started_at)}</td>
                  <td>{run.finished_at ? formatTime(run.finished_at) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="msg">No training runs recorded yet.</p>
        )}

        {selected !== null && (
          <div className="run-log">
            {logQ.isLoading ? (
              <p className="msg">Loading log…</p>
            ) : logQ.data ? (
              <pre>{logQ.data}</pre>
            ) : (
              <p className="msg">No log available for this run.</p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function fmt(n: number | undefined): string {
  return typeof n === "number" ? n.toFixed(3) : "—";
}
