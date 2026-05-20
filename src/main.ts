/**
 * Production entrypoint: composes every runtime piece into a single
 * long-running process.
 *
 *   1. Load config + OAuth credentials.
 *   2. Load the current model into a ModelHolder + start the hot-reloader.
 *   3. Open a Pub/Sub pull subscription.
 *   4. Wire up the Worker with a runPipeline callback.
 *   5. Start the fastify /healthz endpoint.
 *   6. SIGINT/SIGTERM: stop accepting work, close everything cleanly.
 */

import process from "node:process";

import { PubSub, type Subscription, type Message } from "@google-cloud/pubsub";
import pino from "pino";

import { loadConfig } from "./config/load.js";
import { buildService, GmailClient, loadCredentials } from "./gmail/client.js";
import { ModelHolder, ModelHotReloader } from "./model/hotReload.js";
import { loadModel } from "./model/load.js";
import { runPipeline } from "./pipeline/run.js";
import { HistoryStateStore } from "./pubsub/state.js";
import {
  Worker,
  type Logger,
  type PubsubMessage,
  type PubsubSubscription,
} from "./pubsub/worker.js";
import { buildHealthApp, StandardHealthProvider } from "./server.js";

/** Adapt @google-cloud/pubsub's Subscription to our narrow interface. */
function adaptSubscription(sub: Subscription): PubsubSubscription {
  return {
    on(event: string, handler: (arg: never) => void | Promise<void>) {
      if (event === "message") {
        sub.on("message", (msg: Message) => {
          const adapted: PubsubMessage = {
            id: msg.id,
            data: msg.data,
            ack: () => msg.ack(),
            nack: () => msg.nack(),
          };
          void handler(adapted as never);
        });
      } else if (event === "error") {
        sub.on("error", handler as (err: Error) => void);
      }
    },
    async close() {
      await sub.close();
    },
  };
}

function pinoLogger(level: string): Logger {
  const log = pino({ level });
  return {
    info: (obj, msg) => log.info(obj, msg),
    warn: (obj, msg) => log.warn(obj, msg),
    error: (obj, msg) => log.error(obj, msg),
  };
}

export interface RunOptions {
  configPath?: string;
  /** Bind address for /healthz. Defaults to 0.0.0.0:8080. */
  healthHost?: string;
  healthPort?: number;
}

export async function run(options: RunOptions = {}): Promise<() => Promise<void>> {
  const cfg = loadConfig(options.configPath);
  const logger = pinoLogger(cfg.logging.level);

  const auth = await loadCredentials(cfg.paths.secrets);
  const gmail = new GmailClient(buildService(auth));

  const initialModel = await loadModel(cfg.paths.model);
  const holder = new ModelHolder(initialModel);
  const reloader = new ModelHotReloader({ path: cfg.paths.model, holder, logger });
  reloader.start();

  const state = new HistoryStateStore(`${cfg.paths.state}/history.json`);
  const deadletterPath = `${cfg.paths.state}/deadletter.jsonl`;

  const pubsub = new PubSub({ projectId: cfg.pubsub.projectId });
  const subscription = adaptSubscription(pubsub.subscription(cfg.pubsub.subscription));

  const worker = new Worker({
    subscription,
    gmail,
    state,
    pipeline: async (messageId: string) => {
      const model = holder.get();
      await runPipeline(messageId, { gmail, model, logger, dryRun: cfg.dryRun });
    },
    watchedAccount: cfg.gmail.account,
    deadletterPath,
    logger,
  });
  worker.start();

  const app = buildHealthApp(new StandardHealthProvider(holder, state));
  const host = options.healthHost ?? "0.0.0.0";
  const port = options.healthPort ?? 8080;
  await app.listen({ host, port });

  logger.info(
    {
      account: cfg.gmail.account,
      topic: cfg.pubsub.topic,
      subscription: cfg.pubsub.subscription,
      modelVersion: initialModel.modelVersion,
      dryRun: cfg.dryRun,
      healthEndpoint: `http://${host}:${port}/healthz`,
    },
    "gmail-smart-tagging worker started",
  );

  return async () => {
    logger.info({}, "shutting down");
    reloader.stop();
    await worker.stop();
    await app.close();
  };
}

const isDirect =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("src/main.ts") === true;
if (isDirect) {
  let shutdown: (() => Promise<void>) | undefined;
  const onSignal = async () => {
    if (shutdown) await shutdown();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  run().then(
    (s) => {
      shutdown = s;
    },
    (err: Error) => {
      process.stderr.write(`gmail-smart-tagging failed to start: ${err.message}\n${err.stack}\n`);
      process.exit(1);
    },
  );
}
