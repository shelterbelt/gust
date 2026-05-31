# Spec: Assessment History & Message Picker

> Feature spec, companion to the system-level [`/SPEC.md`](../../SPEC.md) and the
> [Operations Web UI spec](../web-ui/SPEC.md). Scope confirmed with the operator
> 2026-05-25. Status: **built 2026-05-25** (tasks T0–T10; see
> [`tasks/plan.md`](../../tasks/plan.md)). Live-worker write path pending a real
> Gmail smoke test on deploy.

## Objective

Durably record every classification the system performs and let the operator
**review the assessment of any email the system has reviewed** from the browser —
which labels were proposed, which were applied, and the per-label confidence
behind each — without tailing logs or hand-entering message ids. Add a
**search-backed picker** so the operator can look up any Gmail message (reviewed
or not) and assess it on demand.

This replaces today's ephemeral, in-memory `ActivityBuffer`
(`src/ui/activity.ts`), whose contents vanish on every worker restart/redeploy,
and the clunky "paste a Gmail message id" flow on the Operations tab.

**User:** the single operator (`mark@digitalgeneralists.com`), the watched-account
owner. Not multi-tenant.

**Success looks like:** after a redeploy, the operator opens the console and still
sees a searchable history of recently-assessed mail with subject/sender/scores;
can filter it by sender, subject text, label, or date; can open a message and see
exactly what tags *would* be applied in Live mode and why; and can search their
Gmail for a specific message and assess it on the spot — with that assessment
persisted alongside the rest.

## Background (why this design)

Two facts from the current codebase drive the approach:

1. **The state volume is durable; the buffer just doesn't use it.** Per
   [`deploy-suga-aws.md`](../deploy-suga-aws.md) §5, a persistent volume is
   mounted at `/app/data` (single replica, single writer) and `paths.state →
   /app/data/state`. The deadletter log and history cursor already persist there.
   The activity buffer is empty across restarts only because it lives in process
   memory and is never written to that volume. → The durable store lives on the
   same volume; no new infra required.
2. **The pipeline already produces everything we need, then discards it.**
   `runPipeline` (`src/pipeline/run.ts`) fetches the full `GmailMessage`, computes
   per-label `LabelPrediction[]` (`labelId`, `score`, `applied`), and returns only
   the `ApplyResult` (`proposed`/`applied`/`alreadyPresent`). Capturing the
   enriched assessment means surfacing the message + predictions it already has.

## Scope (confirmed with operator)

1. **Durable assessment store** — SQLite on the state volume; one row per
   classification event (poll, Pub/Sub, and on-demand reclassify).
2. **Enriched capture** — subject, sender, date, snippet, per-label scores, plus
   the existing proposed/applied/alreadyPresent/dryRun/modelVersion/source.
3. **Reviewed Mail tab** — browse + search the stored history; open any entry to
   see per-label scores and the apply decision; re-assess from the detail view.
4. **Search-backed picker (both surfaces)** — (a) search the stored history, and
   (b) live Gmail search (`q=`) to find any message and assess it on demand.
5. **90-day retention** — entries older than a configurable window are pruned.
6. **Dashboard fix** — the Dashboard's "Recent activity" panel reads the durable
   store so it survives restarts.

### Non-goals

- Multi-tenant access or per-user history.
- Storing full message bodies (snippet only — see Boundaries).
- Changing classification behavior, thresholds, or the additive-only label rule.
- Multi-replica writes (SQLite stays single-writer; replicas remain `1`).
- Full-text relevance ranking (substring + field filters are sufficient at a
  personal mailbox's volume; FTS5 is a noted future option, not in scope).

## Commands

No new operator commands or manual migration steps. The store self-migrates on
boot (`CREATE TABLE IF NOT EXISTS` + `PRAGMA user_version`). Existing scripts
are unchanged:

- `npm test` — vitest (adds the new store/route/UI tests below).
- `npm run build` / `build:web` — unchanged; `better-sqlite3` is bundled in the
  worker image (see Boundaries — native dependency).
- `npm start` — on boot, opens/creates `<state>/assessments.db`, runs migration,
  prunes expired rows.

## Project structure (new + changed files)

```
src/
  ui/
    assessments/
      store.ts            NEW  AssessmentStore: insert, query (filters+paging),
                               historyForMessage, prune. Wraps better-sqlite3.
      schema.ts           NEW  table DDL + PRAGMA user_version migration steps.
    routes/
      assessments.ts      NEW  GET /api/assessments, GET /api/assessments/:id
      messages.ts         NEW  GET /api/messages/search (live Gmail picker)
    activity.ts           DEL  superseded by the durable store (or kept as a thin
                               read-through shim during transition — see Plan).
  pipeline/
    run.ts                MOD  return enriched outcome (message summary +
                               predictions) alongside ApplyResult.
  gmail/
    client.ts             MOD  add searchMessages(query, max) → users.messages.list
    types.ts              MOD  add MessageList response typing if needed.
  model/
    labelNames.ts         NEW  resolve labelId → human name (cached listLabels).
  main.ts                 MOD  build AssessmentStore; classify() persists an
                               enriched record; wire new routes; repoint health.
  config/types.ts         MOD  optional assessment retention setting (or env).

web/src/
  pages/
    ReviewedMail.tsx      NEW  history search + Gmail picker + detail drawer
    ReviewedMail.css      NEW
    ReviewedMail.test.tsx NEW
    Dashboard.tsx         MOD  Recent activity reads /api/assessments
  api/client.ts           MOD  fetchAssessments, fetchAssessment, searchMessages
  App.tsx                 MOD  add "Reviewed Mail" nav entry + route

tests/ui/
  assessmentStore.test.ts   NEW  (against :memory: SQLite)
  assessmentRoutes.test.ts  NEW
  messagesRoutes.test.ts    NEW
tests/gmail/
  searchMessages.test.ts    NEW
```

## Data model

SQLite file `<state>/assessments.db`. One row per **assessment event** (append;
re-assessing a message adds a new row, preserving model-version-over-time
history). Label names are resolved and stored at capture time so historical rows
survive label renames.

```sql
CREATE TABLE IF NOT EXISTS assessments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id    TEXT    NOT NULL,
  thread_id     TEXT,
  assessed_at   TEXT    NOT NULL,        -- ISO-8601, when classified
  source        TEXT    NOT NULL,        -- 'poll' | 'pubsub' | 'reclassify'
  model_version INTEGER NOT NULL,
  dry_run       INTEGER NOT NULL,        -- 0 | 1
  subject       TEXT,
  sender        TEXT,                    -- email address (extractSender)
  sender_name   TEXT,                    -- display name, if present
  internal_date TEXT,                    -- the message's own Gmail date
  snippet       TEXT,                    -- Gmail snippet only (no full body)
  proposed      TEXT NOT NULL,           -- JSON: string[] of labelIds
  applied       TEXT NOT NULL,           -- JSON: string[] of labelIds
  already_present TEXT NOT NULL,         -- JSON: string[] of labelIds
  scores        TEXT NOT NULL            -- JSON: {labelId,labelName,score,applied}[]
);
CREATE INDEX IF NOT EXISTS idx_assessed_at  ON assessments(assessed_at DESC);
CREATE INDEX IF NOT EXISTS idx_message_id   ON assessments(message_id);
```

`scores` carries **every** label the model scored (not just those over
threshold), so the detail view can show why a near-miss was *not* proposed.

## API surface (new, all session-guarded)

```
GET /api/assessments
    ?limit=50&before=<id|iso>&q=<text>&label=<labelId>&source=<src>&dryRun=<0|1>
  → { entries: AssessmentSummary[], nextCursor: string | null }
    Most-recent-first. `q` matches subject OR sender (substring, case-insensitive).
    Filters AND together. Cursor pagination on (assessed_at, id).

GET /api/assessments/:messageId
  → { events: AssessmentDetail[] }   // all assessments for one message, newest first
    Detail includes the full `scores` array.

GET /api/messages/search?q=<gmail-query>&max=20
  → { results: PickerResult[] }
    Runs gmail.searchMessages(q, max); for each ref fetches metadata
    (format='metadata') for subject/sender/date; flags `assessed: boolean`
    (does message_id already exist in the store?). Bounded fan-out (max ≤ 50).
```

On-demand assessment **reuses the existing `POST /api/reclassify`** — `classify()`
now persists, so picking a message and assessing it writes a row automatically.
No new write route. (Dry-run vs Live follows the current `dryRunState`, so the
operator previews safely by leaving Dry run on.)

### Response shapes (mirror in `web/src/api/client.ts`)

```ts
interface AssessmentSummary {
  id: number; messageId: string; threadId?: string;
  assessedAt: string; source: "poll" | "pubsub" | "reclassify";
  modelVersion: number; dryRun: boolean;
  subject?: string; sender?: string; senderName?: string;
  proposed: string[]; applied: string[];   // labelIds (names via scores in detail)
}
interface LabelScore { labelId: string; labelName: string; score: number; applied: boolean; }
interface AssessmentDetail extends AssessmentSummary {
  alreadyPresent: string[]; snippet?: string; internalDate?: string;
  scores: LabelScore[];
}
interface PickerResult {
  messageId: string; threadId: string;
  subject?: string; sender?: string; date?: string; assessed: boolean;
}
```

## Capture path

1. `runPipeline` returns an enriched outcome — `ApplyResult` **plus** a message
   summary (`subject`, `sender`, `senderName`, `snippet`, `internalDate`,
   `threadId`) and the `LabelPrediction[]`. Extra fields are additive; existing
   callers (CLI `reclassify`, tests) ignore them.
2. `classify()` in `main.ts` resolves label names (cached `listLabels`) and
   inserts one `assessments` row, tagging `source` per caller
   (`poll`/`pubsub`/`reclassify`).
3. The insert is best-effort: a store write failure logs a warning and does **not**
   block or fail classification (parity with how the activity buffer was optional).

## Frontend — Reviewed Mail tab

- **Two sub-views** (segmented control): **History** (default) and **Find in Gmail**.
- **History:** search box (subject/sender), filter chips (label, source, dry-run),
  date range; results table — Date · Sender · Subject · Proposed (chips) · Applied
  (chips) · dry-run badge · model version; infinite scroll via `nextCursor`.
- **Detail drawer** (row click → `GET /api/assessments/:messageId`): per-label
  score bars with the threshold marked, proposed/applied/already-present, source +
  model version, "Open in Gmail" link, and **Re-assess** (calls `/api/reclassify`,
  then refetches).
- **Find in Gmail:** Gmail query box → `GET /api/messages/search`; result rows show
  subject/sender/date and an "assessed ✓" badge; **Assess** per row →
  `/api/reclassify` → opens the detail drawer for the fresh assessment.
- **Dashboard:** "Recent activity" repointed to `GET /api/assessments?limit=50`
  (survives restarts). Health endpoint may drop `recentActivity` or keep it as a
  store-backed convenience — decided in planning.

## Configuration

- DB path derived from existing `paths.state`: `<state>/assessments.db`. No new
  path config.
- **Retention:** `GST_ASSESSMENT_RETENTION_DAYS` env var (default `90`), consistent
  with the other env-driven UI settings. `0`/unset → 90; a sentinel (e.g. `-1`)
  disables pruning. Pruned on boot and once per day via a timer.
- Capture/store is active when the ops UI is enabled (same gate as the activity
  buffer today). Headless worker (`GST_UI_ENABLED` unset) behaves exactly as
  before — no DB, no writes.

## Testing strategy

- **AssessmentStore (`:memory:` SQLite):** insert; query with each filter and AND
  combinations; cursor pagination stability; `historyForMessage` ordering;
  retention prune drops only expired rows; JSON columns round-trip.
- **Routes:** `assessments` + `messages/search` with a fake store and fake
  `GmailClient` (mirrors the existing `opsRoutes.test.ts` pattern); assert query
  parsing, bounds (`max ≤ 50`), and the `assessed` flag.
- **Gmail client:** `searchMessages` against a fake `GmailService` — passes `q`,
  honors `maxResults`, maps refs.
- **Pipeline:** `runPipeline` returns the enriched outcome; predictions/message
  summary present; existing apply behavior unchanged (regression).
- **Frontend (RTL):** History renders rows + drawer shows score bars; Find-in-Gmail
  renders results and Assess triggers reclassify + drawer; Dashboard recent
  activity reads `/api/assessments`. Reuse the `mockFetch` helpers in
  `web/src/pages/*.test.tsx`.
- **No behavior parity risk:** scores are already computed; this feature only
  records and displays them.

## Code style

Follows the existing TS conventions: small modules with a top-of-file doc comment
stating the SPEC boundary (see `src/ui/deadletter.ts`); dependency-injected stores
and `Pick<>`'d deps in route modules; `zod`-validated config; `better-sqlite3`
prepared statements (no string-interpolated SQL); React Query for all data
fetching; hand-mirrored client/server types (the two sides share no build).

## Boundaries

- **Always:** keep the worker single-replica/single-writer; persist on the
  `/app/data` volume; reuse `classify()` so capture, reclassify, and the picker
  share one code path; resolve + store label names at capture time.
- **Always:** treat store writes as best-effort — never let a persistence failure
  block or alter a classification.
- **Ask first:** changing `runPipeline`'s public return type (the `reclassify` CLI
  and tests depend on it) — additive fields preferred; confirm before any breaking
  change.
- **Never:** apply or remove a Gmail label as a side effect of viewing, searching,
  or browsing (the additive-only rule is unchanged; the only mutation path remains
  the existing reclassify, which the operator triggers explicitly).
- **Never:** store full message bodies — snippet only. The DB lives on a private
  single-tenant volume holding the owner's own mail; subject/sender/snippet are no
  more sensitive than the structured logs already emit.
- **Never:** enable multi-replica writes against the SQLite file.

## Risks / notes

- **Native dependency:** `better-sqlite3` compiles native bindings. It ships
  prebuilt binaries for common platforms; the worker image is built for
  linux/amd64 (`make docker-push-worker`). Verify the prebuild resolves in the
  image (or add build tooling) as the first implementation task.
- **Volume sizing:** at one row per message with snippet/scores JSON, 90 days of a
  personal mailbox is well under the 1 GiB volume. Retention pruning keeps it
  bounded.
- **Backfill:** history starts accumulating from first deploy of this feature;
  mail assessed before then is not retroactively recorded (no durable source
  existed). The Gmail picker can assess older messages on demand to fill gaps.

## Open questions for planning

1. Drop `recentActivity` from `/api/health` entirely, or keep it store-backed?
2. Surface a near-miss threshold line in the detail score bars (needs per-label
   thresholds from the model metadata — confirm they're available to the UI).
