/**
 * One-shot CLI: register a Gmail watch on the configured Pub/Sub topic.
 *
 * Gmail's `users.watch` is idempotent — re-running refreshes the watch
 * rather than failing. Watches expire after roughly 7 days, so this is
 * typically scheduled as a daily cron in addition to being a one-off
 * `npm run gmail:watch` command for setup.
 */

import process from "node:process";

import { loadConfigResolved } from "../config/load.js";
import { buildService, GmailClient, loadCredentials } from "../gmail/client.js";
import type { WatchResponse } from "../gmail/types.js";
import type { Logger } from "../pubsub/worker.js";

export interface WatchDeps {
  gmail: GmailClient;
  topicName: string;
}

export async function registerWatch(deps: WatchDeps): Promise<WatchResponse> {
  return deps.gmail.watch(deps.topicName);
}

function pubsubTopicName(projectId: string, topic: string): string {
  return `projects/${projectId}/topics/${topic}`;
}

export function formatExpiration(expirationMs: string | number): string {
  const ms = typeof expirationMs === "string" ? Number(expirationMs) : expirationMs;
  if (!Number.isFinite(ms) || ms <= 0) return "<unknown>";
  return new Date(ms).toISOString();
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  logger?: Logger,
): Promise<number> {
  const configFlagIndex = argv.indexOf("--config");
  const configPath = configFlagIndex >= 0 ? argv[configFlagIndex + 1] : undefined;

  const cfg = await loadConfigResolved(configPath);
  if (cfg.notification.kind !== "pubsub") {
    process.stderr.write(
      "gmail:watch only applies when notification.kind=pubsub. " +
        "Polling mode does not need a watch — the poller fetches history changes directly.\n",
    );
    return 1;
  }
  const auth = await loadCredentials(cfg.paths.secrets);
  const gmail = new GmailClient(buildService(auth));
  const topicName = pubsubTopicName(cfg.notification.projectId, cfg.notification.topic);

  const result = await registerWatch({ gmail, topicName });
  const line =
    `Watch registered: topic=${topicName} historyId=${result.historyId} ` +
    `expires=${formatExpiration(result.expiration)}`;
  if (logger) logger.info({ topicName, ...result }, line);
  else process.stdout.write(line + "\n");
  return 0;
}

// Entry point when run via `tsx` or `node`.
const isDirect =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("src/cli/watch.ts") === true;
if (isDirect) {
  main().then(
    (code) => process.exit(code),
    (err: Error) => {
      process.stderr.write(`gmail:watch failed: ${err.message}\n`);
      process.exit(1);
    },
  );
}
