/** Shared time formatters for the Reviewed Mail views. */

/** Format an ISO-8601 timestamp for display; echoes the input if unparseable. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** Format an epoch-milliseconds string (Gmail internalDate) for display. */
export function formatEpoch(ms: string): string {
  const n = Number(ms);
  if (!Number.isFinite(n)) return ms;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? ms : d.toLocaleString();
}
