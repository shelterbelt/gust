/**
 * Manual re-run of the prediction pipeline against a specific Gmail message.
 *
 * Useful for debugging ("why did the classifier do X for message Y?") and
 * for re-running a message after promoting a new model.
 *
 * CLI: `npm run reclassify -- <messageId>`
 *
 * Writes the same structured log line as the live pipeline (via the
 * pipeline's logger) and prints a human-readable summary to stdout.
 */

import process from "node:process";

import { loadConfigResolved } from "../config/load.js";
import { buildService, GmailClient, loadCredentials } from "../gmail/client.js";
import { loadModel } from "../model/load.js";
import { runPipeline } from "../pipeline/run.js";
import type { Logger } from "../pubsub/worker.js";
import type { ApplyResult } from "../pipeline/apply.js";

class ConsoleLogger implements Logger {
  info(obj: object, msg?: string): void {
    process.stderr.write(
      JSON.stringify({ level: "info", msg, ...obj }) + "\n",
    );
  }
  warn(obj: object, msg?: string): void {
    process.stderr.write(
      JSON.stringify({ level: "warn", msg, ...obj }) + "\n",
    );
  }
  error(obj: object, msg?: string): void {
    process.stderr.write(
      JSON.stringify({ level: "error", msg, ...obj }) + "\n",
    );
  }
}

export interface CliOptions {
  messageId: string;
  configPath?: string;
  dryRun: boolean;
}

export function parseArgs(argv: readonly string[]): CliOptions | { error: string } {
  let dryRun = false;
  let configPath: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--config") configPath = argv[++i];
    else if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
    else positionals.push(arg);
  }
  if (positionals.length !== 1) {
    return { error: "expected exactly one argument: <messageId>" };
  }
  return { messageId: positionals[0]!, configPath, dryRun };
}

export function formatSummary(messageId: string, result: ApplyResult): string {
  const lines = [
    `Reclassified ${messageId}:`,
    `  proposed:       ${result.proposed.length === 0 ? "(none)" : result.proposed.join(", ")}`,
    `  alreadyPresent: ${result.alreadyPresent.length === 0 ? "(none)" : result.alreadyPresent.join(", ")}`,
    `  applied:        ${result.applied.length === 0 ? "(none)" : result.applied.join(", ")}`,
  ];
  return lines.join("\n");
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    process.stderr.write(`reclassify: ${parsed.error}\n`);
    process.stderr.write("usage: reclassify [--config PATH] [--dry-run] <messageId>\n");
    return 2;
  }

  const cfg = await loadConfigResolved(parsed.configPath);
  const auth = await loadCredentials(cfg.paths.secrets);
  const gmail = new GmailClient(buildService(auth));
  const model = await loadModel(cfg.paths.model);
  const logger = new ConsoleLogger();

  const dryRun = parsed.dryRun || cfg.dryRun;
  const result = await runPipeline(parsed.messageId, { gmail, model, logger, dryRun });

  process.stdout.write(formatSummary(parsed.messageId, result) + "\n");
  return 0;
}

const isDirect =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("src/cli/reclassify.ts") === true;
if (isDirect) {
  main().then(
    (code) => process.exit(code),
    (err: Error) => {
      process.stderr.write(`reclassify failed: ${err.message}\n`);
      process.exit(1);
    },
  );
}
