/**
 * Read the promoted model's eval metrics for the UI's training panel.
 *
 * The trainer publishes `eval/latest.json` to the artifacts bucket (see
 * training/publish.py). This downloads + parses it via the existing ObjectStore
 * (Workload Identity, same as config/model). A missing or unparseable object →
 * `null` so the UI shows "no metrics yet" rather than erroring.
 */
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { downloadObject, type ObjectStore } from "../../cloud/objectStore.js";

/** Metrics as written by training/train.py (snake_case), passed through as-is. */
export interface EvalMetrics {
  readonly model_version?: number;
  readonly micro_f1?: number;
  readonly macro_f1?: number;
  readonly [key: string]: unknown;
}

export async function readEval(
  bucket: string,
  store?: ObjectStore,
): Promise<EvalMetrics | null> {
  const uri = `gs://${bucket}/eval/latest.json`;
  const dest = join(tmpdir(), "gst-eval-latest.json");
  try {
    await downloadObject(uri, dest, store);
  } catch {
    return null; // object missing / not yet published
  }
  try {
    return JSON.parse(await readFile(dest, "utf8")) as EvalMetrics;
  } catch {
    return null;
  }
}
