import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  fetchEval,
  fetchTrainingStatus,
  runTraining,
  TrainingDisabledError,
  type TrainingRun,
} from "../api/client.js";
import "./Training.css";

const POLL_INTERVAL_MS = 5000;

export function Training() {
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ["training", "status"],
    queryFn: fetchTrainingStatus,
    refetchInterval: POLL_INTERVAL_MS,
    retry: false,
  });
  const evalQ = useQuery({ queryKey: ["training", "eval"], queryFn: fetchEval, retry: false });
  const retrain = useMutation({
    mutationFn: runTraining,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["training", "status"] }),
  });

  // The trigger + runs need the k8s control routes; eval is independent (it's
  // read from S3 on the Suga deployment, where there's no in-cluster trigger).
  const controlDisabled = status.error instanceof TrainingDisabledError;

  return (
    <div className="training">
      {controlDisabled ? (
        <section className="ops-card">
          <h2>Training</h2>
          <p className="msg">Training control is not enabled on this deployment.</p>
        </section>
      ) : (
        <section className="ops-card">
          <h2>Training</h2>
          <p className="ops-hint">Trigger a retrain; the worker hot-reloads the new model once published.</p>
          <button
            type="button"
            disabled={retrain.isPending}
            onClick={() => {
              if (window.confirm("Start a retrain now? This runs the full pipeline.")) {
                retrain.mutate();
              }
            }}
          >
            Retrain now
          </button>
          {retrain.error && (
            <p className="msg error" role="alert">
              {retrain.error.message}
            </p>
          )}
          {retrain.data && <p className="msg">Started run {retrain.data.name}.</p>}
        </section>
      )}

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

      {!controlDisabled && (
        <section className="ops-card">
          <h3>Recent runs</h3>
          {status.isPending ? (
            <p className="msg">Loading…</p>
          ) : !status.data || status.data.length === 0 ? (
            <p className="msg">No runs recorded.</p>
          ) : (
            <table className="runs-table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Started</th>
                  <th>Completed</th>
                </tr>
              </thead>
              <tbody>
                {status.data.map((run) => (
                  <tr key={run.name}>
                    <td>{run.name}</td>
                    <td>{phase(run)}</td>
                    <td>{fmtTime(run.startTime)}</td>
                    <td>{fmtTime(run.completionTime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}

function phase(run: TrainingRun): string {
  if (run.active) return "active";
  if (run.succeeded) return "succeeded";
  if (run.failed) return "failed";
  return "unknown";
}

function fmt(n: number | undefined): string {
  return typeof n === "number" ? n.toFixed(3) : "—";
}

function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
