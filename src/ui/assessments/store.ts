/**
 * Durable store of classification assessments, backed by SQLite on the state
 * volume (`<state>/assessments.db`). `main.ts`'s `classify()` inserts one row
 * per processed message, and the `/api/assessments` routes read it back —
 * surviving restarts, unlike the in-memory buffer it replaced.
 *
 * Synchronous by design — better-sqlite3 calls are sub-millisecond and the
 * worker is single-replica/single-writer, so there is no concurrent writer to
 * coordinate with (the same invariant the deadletter log + cursor rely on).
 *
 * Ordering + pagination: most-recent-first by (assessed_at DESC, id DESC), with
 * an opaque cursor encoding that pair so paging is stable across inserts.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import { migrate } from "./schema.js";

export type AssessmentSource = "poll" | "pubsub" | "reclassify";

export interface LabelScore {
  readonly labelId: string;
  readonly labelName: string;
  readonly score: number;
  /** The label's decision threshold at assessment time (score ≥ threshold ⇒ applied). */
  readonly threshold: number;
  readonly applied: boolean;
}

/** What `classify()` hands the store. `assessedAt` is the caller's clock. */
export interface NewAssessment {
  readonly messageId: string;
  readonly threadId?: string;
  readonly assessedAt: string;
  readonly source: AssessmentSource;
  readonly modelVersion: number;
  readonly dryRun: boolean;
  readonly subject?: string;
  readonly sender?: string;
  readonly senderName?: string;
  readonly internalDate?: string;
  readonly snippet?: string;
  readonly proposed: readonly string[];
  readonly applied: readonly string[];
  readonly alreadyPresent: readonly string[];
  readonly scores: readonly LabelScore[];
}

/** The list-view projection (no snippet / scores / already-present). */
export interface AssessmentSummary {
  readonly id: number;
  readonly messageId: string;
  readonly threadId?: string;
  readonly assessedAt: string;
  readonly source: AssessmentSource;
  readonly modelVersion: number;
  readonly dryRun: boolean;
  readonly subject?: string;
  readonly sender?: string;
  readonly senderName?: string;
  readonly proposed: string[];
  readonly applied: string[];
}

/** The detail-view projection — everything captured. */
export interface AssessmentDetail extends AssessmentSummary {
  readonly alreadyPresent: string[];
  readonly snippet?: string;
  readonly internalDate?: string;
  readonly scores: LabelScore[];
}

export interface QueryParams {
  readonly limit?: number;
  /** Opaque cursor from a prior `nextCursor`. */
  readonly before?: string;
  /** Case-insensitive substring over subject + sender. */
  readonly q?: string;
  /** Match assessments where this labelId is in proposed or applied. */
  readonly label?: string;
  readonly source?: AssessmentSource;
  readonly dryRun?: boolean;
}

export interface QueryResult {
  readonly entries: AssessmentSummary[];
  readonly nextCursor: string | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Cap on events returned for a single message's detail view. */
const MAX_HISTORY_EVENTS = 200;

/** Raw row shape as stored (snake_case, JSON/int columns). */
interface Row {
  id: number;
  message_id: string;
  thread_id: string | null;
  assessed_at: string;
  source: string;
  model_version: number;
  dry_run: number;
  subject: string | null;
  sender: string | null;
  sender_name: string | null;
  internal_date: string | null;
  snippet: string | null;
  proposed: string;
  applied: string;
  already_present: string;
  scores: string;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** Escape SQLite LIKE wildcards so user text matches literally (paired with ESCAPE '\'). */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function encodeCursor(assessedAt: string, id: number): string {
  return `${assessedAt}|${id}`;
}

function decodeCursor(cursor: string): { assessedAt: string; id: number } | null {
  const sep = cursor.lastIndexOf("|");
  if (sep <= 0) return null;
  const assessedAt = cursor.slice(0, sep);
  const id = Number(cursor.slice(sep + 1));
  if (!Number.isInteger(id)) return null;
  return { assessedAt, id };
}

function toSummary(row: Row): AssessmentSummary {
  return {
    id: row.id,
    messageId: row.message_id,
    threadId: row.thread_id ?? undefined,
    assessedAt: row.assessed_at,
    source: row.source as AssessmentSource,
    modelVersion: row.model_version,
    dryRun: row.dry_run === 1,
    subject: row.subject ?? undefined,
    sender: row.sender ?? undefined,
    senderName: row.sender_name ?? undefined,
    proposed: JSON.parse(row.proposed) as string[],
    applied: JSON.parse(row.applied) as string[],
  };
}

function toDetail(row: Row): AssessmentDetail {
  return {
    ...toSummary(row),
    alreadyPresent: JSON.parse(row.already_present) as string[],
    snippet: row.snippet ?? undefined,
    internalDate: row.internal_date ?? undefined,
    scores: JSON.parse(row.scores) as LabelScore[],
  };
}

export class AssessmentStore {
  private readonly db: Database.Database;
  private readonly insertStmt: Database.Statement;

  /** `path` may be a file on the state volume or ":memory:" (tests). */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    migrate(this.db);
    this.insertStmt = this.db.prepare(`
      INSERT INTO assessments
        (message_id, thread_id, assessed_at, source, model_version, dry_run,
         subject, sender, sender_name, internal_date, snippet,
         proposed, applied, already_present, scores)
      VALUES
        (@message_id, @thread_id, @assessed_at, @source, @model_version, @dry_run,
         @subject, @sender, @sender_name, @internal_date, @snippet,
         @proposed, @applied, @already_present, @scores)
    `);
  }

  /** Insert one assessment event; returns its row id. */
  insert(a: NewAssessment): number {
    const info = this.insertStmt.run({
      message_id: a.messageId,
      thread_id: a.threadId ?? null,
      assessed_at: a.assessedAt,
      source: a.source,
      model_version: a.modelVersion,
      dry_run: a.dryRun ? 1 : 0,
      subject: a.subject ?? null,
      sender: a.sender ?? null,
      sender_name: a.senderName ?? null,
      internal_date: a.internalDate ?? null,
      snippet: a.snippet ?? null,
      proposed: JSON.stringify(a.proposed),
      applied: JSON.stringify(a.applied),
      already_present: JSON.stringify(a.alreadyPresent),
      scores: JSON.stringify(a.scores),
    });
    return Number(info.lastInsertRowid);
  }

  /** Most-recent-first page of summaries matching the filters. */
  query(params: QueryParams = {}): QueryResult {
    const requested = Math.trunc(params.limit ?? DEFAULT_LIMIT);
    const limit = clamp(Number.isFinite(requested) ? requested : DEFAULT_LIMIT, 1, MAX_LIMIT);
    const where: string[] = [];
    const bind: Record<string, unknown> = {};

    if (params.q) {
      // Escape LIKE wildcards so a literal `_`/`%` in the search text doesn't act
      // as a pattern (labelIds and addresses commonly contain `_`).
      where.push("(LOWER(subject) LIKE @q ESCAPE '\\' OR LOWER(sender) LIKE @q ESCAPE '\\')");
      bind.q = `%${escapeLike(params.q.toLowerCase())}%`;
    }
    if (params.label) {
      // Exact membership over the JSON arrays (json_each) — a substring LIKE
      // would treat `_` in a labelId as a wildcard and cross-match.
      where.push(
        "(EXISTS (SELECT 1 FROM json_each(proposed) WHERE value = @label) " +
          "OR EXISTS (SELECT 1 FROM json_each(applied) WHERE value = @label))",
      );
      bind.label = params.label;
    }
    if (params.source) {
      where.push("source = @source");
      bind.source = params.source;
    }
    if (params.dryRun !== undefined) {
      where.push("dry_run = @dry_run");
      bind.dry_run = params.dryRun ? 1 : 0;
    }
    if (params.before) {
      const cursor = decodeCursor(params.before);
      if (cursor) {
        where.push("(assessed_at < @ca OR (assessed_at = @ca AND id < @cid))");
        bind.ca = cursor.assessedAt;
        bind.cid = cursor.id;
      }
    }

    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    // Fetch one extra row to detect whether a further page exists.
    bind.lim = limit + 1;
    const rows = this.db
      .prepare(`SELECT * FROM assessments ${clause} ORDER BY assessed_at DESC, id DESC LIMIT @lim`)
      .all(bind) as Row[];

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      entries: page.map(toSummary),
      nextCursor: hasMore && last ? encodeCursor(last.assessed_at, last.id) : null,
    };
  }

  /** Whether any assessment event exists for the message. */
  hasMessage(messageId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM assessments WHERE message_id = ? LIMIT 1")
        .get(messageId) !== undefined
    );
  }

  /** The most recent assessment events for one message, newest-first, with full detail. */
  historyForMessage(messageId: string): AssessmentDetail[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM assessments WHERE message_id = ? ORDER BY assessed_at DESC, id DESC LIMIT ?",
      )
      .all(messageId, MAX_HISTORY_EVENTS) as Row[];
    return rows.map(toDetail);
  }

  /** Delete rows older than the given ISO timestamp. Returns the count removed. */
  prune(olderThanIso: string): number {
    return this.db.prepare("DELETE FROM assessments WHERE assessed_at < ?").run(olderThanIso)
      .changes;
  }

  close(): void {
    this.db.close();
  }
}
