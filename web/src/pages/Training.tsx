import { useQuery } from "@tanstack/react-query";

import { fetchEval } from "../api/client.js";
import "./Training.css";

// The worker only *displays* the promoted model's eval metrics (read from S3).
// Training itself — triggering runs, watching status — lives in the standalone
// trainer service and its own HUD; the worker has no training trigger.
export function Training() {
  const evalQ = useQuery({ queryKey: ["training", "eval"], queryFn: fetchEval, retry: false });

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
    </div>
  );
}

function fmt(n: number | undefined): string {
  return typeof n === "number" ? n.toFixed(3) : "—";
}
