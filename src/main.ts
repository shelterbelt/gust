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
import { fileURLToPath } from "node:url";

import { PubSub, type Subscription, type Message } from "@google-cloud/pubsub";
import pino from "pino";

import { downloadObject, isObjectUri } from "./cloud/objectStore.js";
import { loadConfigResolved } from "./config/load.js";
import { buildService, GmailClient, loadCredentials } from "./gmail/client.js";
import { GcsModelSync, resolvePollIntervalMs } from "./model/gcsSync.js";
import { ModelHolder, ModelHotReloader } from "./model/hotReload.js";
import { loadModel } from "./model/load.js";
import { registerWatch } from "./cli/watch.js";
import type { ApplyResult } from "./pipeline/apply.js";
import { runPipeline } from "./pipeline/run.js";
import { Poller } from "./poll/poller.js";
import { HistoryStateStore } from "./pubsub/state.js";
import {
  processNotification,
  Worker,
  type Logger,
  type PubsubMessage,
  type PubsubSubscription,
} from "./pubsub/worker.js";
import { buildHealthApp, StandardHealthProvider } from "./server.js";
import { mountUi } from "./ui/app.js";
import { toNewAssessment } from "./ui/assessments/capture.js";
import { cutoffIso, resolveRetentionDays } from "./ui/assessments/retention.js";
import { AssessmentStore, type AssessmentSource } from "./ui/assessments/store.js";
import { makeRequireSession, registerAuth } from "./ui/auth.js";
import { loadUiConfig } from "./ui/config.js";
import { DeadletterStore } from "./ui/deadletter.js";
import { DryRunState, OverridesStore } from "./ui/overrides.js";
import { registerAssessmentsRoutes } from "./ui/routes/assessments.js";
import { registerDeadletterRoutes } from "./ui/routes/deadletter.js";
import { registerHealthRoutes } from "./ui/routes/health.js";
import { registerLabelsRoutes } from "./ui/routes/labels.js";
import { registerMessagesRoutes } from "./ui/routes/messages.js";
import { registerOpsRoutes } from "./ui/routes/ops.js";
import { registerSettingsRoutes } from "./ui/routes/settings.js";
import { registerEvalRoutes, registerTrainingControlRoutes } from "./ui/routes/training.js";
import { readEval } from "./ui/training/eval.js";
import { createKubeBatch, TrainerControlImpl } from "./ui/training/trainerControl.js";

/** Location of the built SPA. Defaults to ../web/dist relative to this module. */
function resolveUiDistDir(): string {
  return process.env.GST_UI_DIST_DIR ?? fileURLToPath(new URL("../web/dist", import.meta.url));
}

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
  const cfg = await loadConfigResolved(options.configPath);
  const logger = pinoLogger(cfg.logging.level);

  // Opt-in ops UI. null = disabled → no routes, no auth surface (today's behavior).
  const uiConfig = loadUiConfig(process.env, { defaultAllowedEmails: [cfg.gmail.account] });
  // Durable assessment history on the state volume. Gated on the UI: a headless
  // worker writes no DB and behaves exactly as before.
  const assessments = uiConfig
    ? new AssessmentStore(`${cfg.paths.state}/assessments.db`)
    : undefined;

  // Prune expired assessments on boot, then daily. Disabled when retention is
  // set to a negative value. Pruning is best-effort — failures only log.
  let stopRetention: () => void = () => {};
  if (assessments) {
    const retentionDays = resolveRetentionDays(process.env.GST_ASSESSMENT_RETENTION_DAYS);
    if (retentionDays === null) {
      logger.info({}, "assessment retention disabled; history kept indefinitely");
    } else {
      const prune = (): void => {
        try {
          const removed = assessments.prune(cutoffIso(retentionDays));
          if (removed > 0) logger.info({ removed, retentionDays }, "pruned expired assessments");
        } catch (err) {
          logger.warn({ err: (err as Error).message }, "assessment prune failed");
        }
      };
      prune();
      const timer = setInterval(prune, 24 * 60 * 60 * 1000);
      timer.unref?.();
      stopRetention = () => clearInterval(timer);
    }
  }

  // dryRun is a runtime value the pipeline reads each classification. With the
  // UI disabled it's exactly cfg.dryRun (no override file touched). With the UI
  // enabled, a persisted override (if any) takes precedence and can be flipped
  // from the browser; it survives restarts.
  const overridesStore = uiConfig
    ? new OverridesStore(`${cfg.paths.state}/overrides.json`)
    : undefined;
  const initialDryRun = overridesStore
    ? ((await overridesStore.read()).dryRun ?? cfg.dryRun)
    : cfg.dryRun;
  const dryRunState = new DryRunState(initialDryRun);

  const auth = await loadCredentials(cfg.paths.secrets);
  const gmail = new GmailClient(buildService(auth));

  // Model source: an s3:// URI is mirrored to cfg.paths.model and kept fresh
  // by GcsModelSync (poll → download → reload). Otherwise the local path is
  // watched via fs.watch, exactly as before.
  const modelUri = process.env.GST_MODEL_URI;
  if (isObjectUri(modelUri)) {
    await downloadObject(modelUri, cfg.paths.model);
  }
  const initialModel = await loadModel(cfg.paths.model);
  const holder = new ModelHolder(initialModel);
  const reloader = new ModelHotReloader({ path: cfg.paths.model, holder, logger });

  let stopModelSync: () => void = () => {};
  if (isObjectUri(modelUri)) {
    const sync = new GcsModelSync({
      uri: modelUri,
      destPath: cfg.paths.model,
      onChange: () => reloader.reload(),
      logger,
      intervalMs: resolvePollIntervalMs(process.env),
    });
    await sync.primeBaseline();
    sync.start();
    stopModelSync = () => sync.stop();
  } else {
    reloader.start();
  }

  const state = new HistoryStateStore(`${cfg.paths.state}/history.json`);
  const deadletterPath = `${cfg.paths.state}/deadletter.jsonl`;

  // The notifier (poller or pubsub worker) classifications carry its source;
  // on-demand reclassify tags itself "reclassify".
  const notifierSource: AssessmentSource =
    cfg.notification.kind === "pubsub" ? "pubsub" : "poll";

  // Single classification entry point: runs the pipeline with the live model
  // and records a durable assessment. `classify` returns the ApplyResult (the
  // UI's reclassify/retry reuse it); `pipeline` is the void-returning form the
  // worker/poller expect.
  const classify = async (messageId: string, source: AssessmentSource): Promise<ApplyResult> => {
    const model = holder.get();
    const dryRun = dryRunState.get();
    const outcome = await runPipeline(messageId, { gmail, model, logger, dryRun });
    const at = new Date().toISOString();
    // Best-effort: a store failure must never block or fail a classification.
    if (assessments) {
      try {
        assessments.insert(
          toNewAssessment({
            messageId,
            message: outcome.message,
            predictions: outcome.predictions,
            result: outcome,
            model,
            source,
            dryRun,
            assessedAt: at,
          }),
        );
      } catch (err) {
        logger.warn({ err: (err as Error).message, messageId }, "failed to record assessment");
      }
    }
    return outcome;
  };
  const pipeline = async (messageId: string): Promise<void> => {
    await classify(messageId, notifierSource);
  };

  let stopNotifier: () => Promise<void>;
  if (cfg.notification.kind === "pubsub") {
    const pubsub = new PubSub({ projectId: cfg.notification.projectId });
    const subscription = adaptSubscription(
      pubsub.subscription(cfg.notification.subscription),
    );
    const worker = new Worker({
      subscription,
      gmail,
      state,
      pipeline,
      watchedAccount: cfg.gmail.account,
      deadletterPath,
      logger,
    });
    worker.start();
    stopNotifier = () => worker.stop();
  } else {
    const poller = new Poller({
      gmail,
      state,
      pipeline,
      watchedAccount: cfg.gmail.account,
      intervalMs: cfg.notification.intervalSeconds * 1000,
      deadletterPath,
      logger,
    });
    await poller.start();
    stopNotifier = async () => poller.stop();
  }

  const provider = new StandardHealthProvider(holder, state);
  const app = buildHealthApp(provider);

  // When enabled, the ops UI shares the worker's Fastify app: guarded /api +
  // /auth routes, then the SPA + client-side-routing fallback last.
  if (uiConfig) {
    await registerAuth(app, uiConfig);
    const guard = makeRequireSession(uiConfig);

    registerHealthRoutes(
      app,
      {
        snapshot: () => provider.snapshot(),
        notificationKind: cfg.notification.kind,
        dryRun: () => dryRunState.get(),
      },
      guard,
    );

    registerSettingsRoutes(
      app,
      {
        dryRun: dryRunState,
        setDryRun: async (value) => {
          dryRunState.set(value);
          await overridesStore?.writeDryRun(value);
        },
      },
      guard,
    );

    registerDeadletterRoutes(
      app,
      {
        store: new DeadletterStore(deadletterPath),
        retryGmailMessage: pipeline,
        retryNotification: async (historyId) => {
          await processNotification(
            { emailAddress: cfg.gmail.account, historyId },
            { gmail, state, pipeline, watchedAccount: cfg.gmail.account, logger },
          );
        },
      },
      guard,
    );

    // Assessment history is gated on the same uiConfig as `assessments`, so the
    // store is defined here; the guard keeps the type honest.
    if (assessments) {
      registerAssessmentsRoutes(app, { store: assessments }, guard);
      registerMessagesRoutes(app, { gmail, store: assessments }, guard);
      registerLabelsRoutes(
        app,
        {
          // The model stores the Gmail label *id* as its name, so resolve human
          // names from Gmail. Fall back to the model name if the call fails.
          listLabels: async () => {
            let gmailNames = new Map<string, string>();
            try {
              gmailNames = new Map((await gmail.listLabels()).map((l) => [l.id, l.name]));
            } catch (err) {
              logger.warn({ err: (err as Error).message }, "labels.list failed; using model names");
            }
            return holder
              .get()
              .labels.map((l) => ({ labelId: l.id, labelName: gmailNames.get(l.id) ?? l.name }))
              .sort((a, b) => a.labelName.localeCompare(b.labelName));
          },
        },
        guard,
      );
    }

    // Capture the topic name where the union is narrowed (lost inside a closure).
    const watchTopic =
      cfg.notification.kind === "pubsub"
        ? `projects/${cfg.notification.projectId}/topics/${cfg.notification.topic}`
        : undefined;
    registerOpsRoutes(
      app,
      {
        notificationKind: cfg.notification.kind,
        reclassify: (messageId: string) => classify(messageId, "reclassify"),
        registerWatch: watchTopic ? () => registerWatch({ gmail, topicName: watchTopic }) : undefined,
      },
      guard,
    );

    // Eval display and the training trigger mount independently. Eval metrics
    // come from an s3:// object URI and need no cluster — the Suga
    // worker shows S3-published metrics while training runs elsewhere (an EKS
    // CronJob). The trigger needs in-cluster k8s + a CronJob to clone from; on
    // failure (e.g. not in-cluster) we skip its routes rather than crash boot,
    // and the UI's Training tab shows "not enabled". RBAC:
    // deploy/rbac-trainer-trigger.yaml.
    const evalUri = process.env.GST_EVAL_URI;
    if (isObjectUri(evalUri)) {
      registerEvalRoutes(app, { readEval: () => readEval(evalUri) }, guard);
      logger.info({ evalUri }, "eval display enabled");
    }

    const trainCronjob = process.env.GST_TRAIN_CRONJOB;
    if (trainCronjob) {
      try {
        const namespace = process.env.GST_K8S_NAMESPACE ?? "default";
        const control = new TrainerControlImpl(createKubeBatch(namespace), trainCronjob);
        registerTrainingControlRoutes(app, { control }, guard);
        logger.info({ trainCronjob, namespace }, "training control enabled");
      } catch (err) {
        logger.warn(
          { err: (err as Error).message },
          "training control unavailable; skipping its routes",
        );
      }
    }

    await mountUi(app, { distDir: resolveUiDistDir() });
    logger.info({ publicUrl: uiConfig.publicUrl }, "ops UI enabled");
  }

  // Honor the platform-injected PORT (Cloud Run / Suga / most PaaS) so the
  // proxy can reach us; fall back to 8080 for local + fixed-port deploys.
  const host = options.healthHost ?? "0.0.0.0";
  const port = options.healthPort ?? (Number(process.env.PORT) || 8080);
  await app.listen({ host, port });

  logger.info(
    {
      account: cfg.gmail.account,
      notification: cfg.notification,
      modelVersion: initialModel.modelVersion,
      dryRun: cfg.dryRun,
      healthEndpoint: `http://${host}:${port}/healthz`,
    },
    "gmail-smart-tagging started",
  );

  return async () => {
    logger.info({}, "shutting down");
    reloader.stop();
    stopModelSync();
    await stopNotifier();
    await app.close();
    stopRetention();
    assessments?.close();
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
