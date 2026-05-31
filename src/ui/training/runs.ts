/**
 * Read the trainer's run history for the worker UI's Training tab.
 *
 * The trainer publishes run records to the artifacts bucket (see
 * training/service/s3_history.py):
 *   runs/history.jsonl   — one JSON object per retained run
 *   runs/logs/<id>.log   — that run's full captured output
 * `runsUri` points at history.jsonl (`s3://…`, from GST_RUNS_URI); logs are read
 * from the sibling logs/<id>.log. Both go through the ObjectStore seam, and a
 * missing/unparseable object yields [] / null so the UI degrades to "nothing
 * published yet" rather than erroring.
 *
 * The worker only READS these — training is owned by the trainer service.
 */
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { downloadObject, type ObjectStore } from "../../cloud/objectStore.js";

/** A run snapshot, mirroring training/service/runs.py's Run (snake_case). */
export interface TrainingRun {
  readonly id: string;
  readonly operation: string;
  readonly version: string;
  readonly status: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

/** Run ids are `<stamp>-<seq>-<operation>`; keep the key (and temp filename)
 * to that shape so an untrusted :id param can't craft an odd object key. */
const RUN_ID = /^[A-Za-z0-9._-]+$/;

export async function readRuns(runsUri: string, store?: ObjectStore): Promise<TrainingRun[]> {
  const dest = join(tmpdir(), "gst-runs-history.jsonl");
  try {
    await downloadObject(runsUri, dest, store);
  } catch {
    return []; // index missing / not yet published
  }
  let body: string;
  try {
    body = await readFile(dest, "utf8");
  } catch {
    return [];
  }
  const runs: TrainingRun[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    try {
      runs.push(JSON.parse(line) as TrainingRun);
    } catch {
      // Skip a malformed line rather than failing the whole list.
    }
  }
  // Newest first for display (the index is written oldest → newest).
  return runs.reverse();
}

export async function readRunLog(
  runsUri: string,
  runId: string,
  store?: ObjectStore,
): Promise<string | null> {
  if (!RUN_ID.test(runId)) return null;
  const dest = join(tmpdir(), `gst-run-${runId}.log`);
  try {
    await downloadObject(logUriFor(runsUri, runId), dest, store);
  } catch {
    return null; // log missing
  }
  try {
    return await readFile(dest, "utf8");
  } catch {
    return null;
  }
}

/** s3://b/runs/history.jsonl + id → s3://b/runs/logs/<id>.log */
export function logUriFor(runsUri: string, runId: string): string {
  const slash = runsUri.lastIndexOf("/");
  const prefix = slash >= 0 ? runsUri.slice(0, slash) : runsUri;
  return `${prefix}/logs/${runId}.log`;
}
