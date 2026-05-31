// Typed client for the worker's /api surface. Mirrors the backend response
// shapes (src/ui/routes/*) — kept in sync by hand since the two sides share no
// build.

export interface HealthResponse {
  ok: boolean;
  modelVersion: number;
  lastHistoryId: string | null;
  lastProcessedAt: string | null;
  notificationKind: "pubsub" | "poll";
  dryRun: boolean;
}

/** Thrown on a 401 so callers can redirect to sign-in rather than show an error. */
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
    this.name = "UnauthorizedError";
  }
}

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "include" });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`${path} failed: ${res.status}`);
  return (await res.json()) as T;
}

async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`${path} failed: ${res.status}`);
  return (await res.json()) as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  return apiGet<HealthResponse>("/api/health");
}

// --- Deadletter -------------------------------------------------------------

export interface DeadletterEntry {
  id: string;
  at: string;
  source: "pubsub" | "poll" | "unknown";
  kind: string;
  gmailMessageId?: string;
  historyId?: string;
  error: string;
  retryable: boolean;
}

export interface RetryOutcome {
  id: string;
  status: "retried" | "not_retryable" | "failed";
  error?: string;
}

export async function fetchDeadletter(): Promise<DeadletterEntry[]> {
  const { entries } = await apiGet<{ entries: DeadletterEntry[] }>("/api/deadletter");
  return entries;
}

export function retryDeadletter(ids: string[]): Promise<{ outcomes: RetryOutcome[]; removed: number }> {
  return apiPost("/api/deadletter/retry", { ids });
}

export function discardDeadletter(ids: string[]): Promise<{ removed: number }> {
  return apiPost("/api/deadletter/discard", { ids });
}

// --- Assessment history -----------------------------------------------------

export type AssessmentSource = "poll" | "pubsub" | "reclassify";

export interface AssessmentSummary {
  id: number;
  messageId: string;
  threadId?: string;
  assessedAt: string;
  source: AssessmentSource;
  modelVersion: number;
  dryRun: boolean;
  subject?: string;
  sender?: string;
  senderName?: string;
  proposed: string[];
  applied: string[];
}

export interface LabelScore {
  labelId: string;
  labelName: string;
  score: number;
  threshold: number;
  applied: boolean;
}

export interface AssessmentDetail extends AssessmentSummary {
  alreadyPresent: string[];
  snippet?: string;
  internalDate?: string;
  scores: LabelScore[];
}

export interface AssessmentQuery {
  limit?: number;
  before?: string;
  q?: string;
  label?: string;
  source?: AssessmentSource;
  dryRun?: boolean;
}

export interface AssessmentPage {
  entries: AssessmentSummary[];
  nextCursor: string | null;
}

export async function fetchAssessments(query: AssessmentQuery = {}): Promise<AssessmentPage> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.before) params.set("before", query.before);
  if (query.q) params.set("q", query.q);
  if (query.label) params.set("label", query.label);
  if (query.source) params.set("source", query.source);
  if (query.dryRun !== undefined) params.set("dryRun", String(query.dryRun));
  const qs = params.toString();
  return apiGet<AssessmentPage>(`/api/assessments${qs ? `?${qs}` : ""}`);
}

export interface LabelOption {
  labelId: string;
  labelName: string;
}

export async function fetchLabels(): Promise<LabelOption[]> {
  const { labels } = await apiGet<{ labels: LabelOption[] }>("/api/labels");
  return labels ?? [];
}

export async function fetchAssessment(messageId: string): Promise<AssessmentDetail[]> {
  const { events } = await apiGet<{ events: AssessmentDetail[] }>(
    `/api/assessments/${encodeURIComponent(messageId)}`,
  );
  return events;
}

// --- Gmail message picker ---------------------------------------------------

export interface PickerResult {
  messageId: string;
  threadId: string;
  subject?: string;
  sender?: string;
  date?: string;
  assessed: boolean;
}

export async function searchMessages(q: string, max = 20): Promise<PickerResult[]> {
  const params = new URLSearchParams({ q, max: String(max) });
  const { results } = await apiGet<{ results: PickerResult[] }>(
    `/api/messages/search?${params.toString()}`,
  );
  return results;
}

// --- On-demand ops ----------------------------------------------------------

export interface ReclassifyResult {
  messageId: string;
  status: "ok" | "error";
  proposed?: string[];
  applied?: string[];
  error?: string;
}

export function reclassify(messageIds: string[]): Promise<{ results: ReclassifyResult[] }> {
  return apiPost("/api/reclassify", { messageIds });
}

export function registerWatch(): Promise<{ historyId: string; expiration: string | number }> {
  return apiPost("/api/watch", {});
}

// --- Settings ---------------------------------------------------------------

export async function setDryRun(dryRun: boolean): Promise<{ dryRun: boolean }> {
  const res = await fetch("/api/settings/dry-run", {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dryRun }),
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`/api/settings/dry-run failed: ${res.status}`);
  return (await res.json()) as { dryRun: boolean };
}

// --- Training eval display --------------------------------------------------
// The worker only displays the promoted model's metrics (read from S3). The
// trainer service owns training control; there is no /api/training/run here.

export interface EvalMetrics {
  model_version?: number;
  micro_f1?: number;
  macro_f1?: number;
  [key: string]: unknown;
}

export async function fetchEval(): Promise<EvalMetrics | null> {
  const res = await fetch("/api/training/eval", { credentials: "include" });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 404) return null; // eval display not configured on this deployment
  if (!res.ok) throw new Error(`/api/training/eval failed: ${res.status}`);
  const { eval: metrics } = (await res.json()) as { eval: EvalMetrics | null };
  return metrics;
}

// --- Training run history ---------------------------------------------------
// Read-only: the trainer publishes its run logs to S3 on completion; the worker
// surfaces status + logs here. Triggering runs lives in the trainer's own HUD.

export interface TrainingRun {
  id: string;
  operation: string;
  version: string;
  status: string;
  started_at: string;
  finished_at: string | null;
}

export async function fetchRuns(): Promise<TrainingRun[]> {
  const res = await fetch("/api/training/runs", { credentials: "include" });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 404) return []; // runs display not configured on this deployment
  if (!res.ok) throw new Error(`/api/training/runs failed: ${res.status}`);
  const { runs } = (await res.json()) as { runs: TrainingRun[] };
  return runs;
}

export async function fetchRunLog(id: string): Promise<string | null> {
  const res = await fetch(`/api/training/runs/${encodeURIComponent(id)}/log`, {
    credentials: "include",
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`/api/training/runs/${id}/log failed: ${res.status}`);
  const { log } = (await res.json()) as { log: string };
  return log;
}
