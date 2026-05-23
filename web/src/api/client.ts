// Typed client for the worker's /api surface. Mirrors the backend response
// shapes (src/ui/routes/*, src/ui/activity.ts) — kept in sync by hand since
// the two sides share no build.

export interface ActivityEntry {
  messageId: string;
  modelVersion: number;
  proposed: string[];
  applied: string[];
  dryRun: boolean;
  at: string;
}

export interface HealthResponse {
  ok: boolean;
  modelVersion: number;
  lastHistoryId: string | null;
  lastProcessedAt: string | null;
  notificationKind: "pubsub" | "poll";
  dryRun: boolean;
  recentActivity: ActivityEntry[];
}

/** Thrown on a 401 so callers can redirect to sign-in rather than show an error. */
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
    this.name = "UnauthorizedError";
  }
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch("/api/health", { credentials: "include" });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`health request failed: ${res.status}`);
  return (await res.json()) as HealthResponse;
}
