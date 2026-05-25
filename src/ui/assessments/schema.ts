/**
 * SQLite schema + migration for the durable assessment store.
 *
 * One row per classification *event* (append-only): re-assessing a message
 * inserts a new row, preserving the model-version-over-time history. JSON
 * columns hold the label arrays + per-label scores. Migration is gated on
 * `PRAGMA user_version` so it is idempotent and stepwise-extensible.
 */
import type Database from "better-sqlite3";

export const ASSESSMENTS_SCHEMA_VERSION = 1;

const DDL_V1 = `
CREATE TABLE IF NOT EXISTS assessments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id      TEXT    NOT NULL,
  thread_id       TEXT,
  assessed_at     TEXT    NOT NULL,   -- ISO-8601 UTC; lexicographically sortable
  source          TEXT    NOT NULL,   -- 'poll' | 'pubsub' | 'reclassify'
  model_version   INTEGER NOT NULL,
  dry_run         INTEGER NOT NULL,   -- 0 | 1
  subject         TEXT,
  sender          TEXT,
  sender_name     TEXT,
  internal_date   TEXT,
  snippet         TEXT,
  proposed        TEXT NOT NULL,      -- JSON: string[] of labelIds
  applied         TEXT NOT NULL,      -- JSON: string[] of labelIds
  already_present TEXT NOT NULL,      -- JSON: string[] of labelIds
  scores          TEXT NOT NULL       -- JSON: {labelId,labelName,score,applied}[]
);
CREATE INDEX IF NOT EXISTS idx_assessed_at ON assessments(assessed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_message_id  ON assessments(message_id);
`;

/** Apply pending migrations. No-op once the DB is at the current version. */
export function migrate(db: Database.Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current >= ASSESSMENTS_SCHEMA_VERSION) return;
  db.exec(DDL_V1);
  db.pragma(`user_version = ${ASSESSMENTS_SCHEMA_VERSION}`);
}
