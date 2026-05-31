/**
 * Retention policy for the assessment store.
 *
 * `GST_ASSESSMENT_RETENTION_DAYS` controls how long assessment history is kept:
 *   - unset / empty / 0 / unparseable → default (90 days)
 *   - a positive integer N            → keep N days
 *   - a negative value (e.g. -1)      → disabled (null; never prune)
 *
 * The worker prunes on boot and once a day; `cutoffIso` turns the day count
 * into the ISO timestamp below which rows are deleted.
 */
export const DEFAULT_RETENTION_DAYS = 90;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Resolve the env var to a day count, or null when pruning is disabled. */
export function resolveRetentionDays(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return DEFAULT_RETENTION_DAYS;
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return DEFAULT_RETENTION_DAYS;
  if (n < 0) return null;
  return Math.floor(n);
}

/** The ISO timestamp `days` before `now`; rows older than this are pruned. */
export function cutoffIso(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}
