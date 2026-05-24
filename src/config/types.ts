import { z } from "zod";

export const LogLevel = z.enum(["debug", "info", "warn", "error"]);

const PubsubNotification = z.object({
  kind: z.literal("pubsub"),
  projectId: z.string().min(1),
  topic: z.string().min(1),
  subscription: z.string().min(1),
});

const PollNotification = z.object({
  kind: z.literal("poll"),
  intervalSeconds: z.number().int().positive().default(60),
});

export const NotificationSchema = z.discriminatedUnion("kind", [
  PubsubNotification,
  PollNotification,
]);

export const ConfigSchema = z.object({
  gmail: z.object({
    account: z.string().min(1),
  }),
  /**
   * Where new-mail notifications come from. Defaults to polling when omitted —
   * no GCP infrastructure beyond the OAuth client.
   *   kind=poll:   The worker periodically calls users.history.list. No GCP
   *                infrastructure beyond the OAuth client. Latency ≈ poll
   *                interval. (Default; intervalSeconds defaults to 60.)
   *   kind=pubsub: Gmail publishes to a Cloud Pub/Sub topic and the worker
   *                holds a streaming pull subscription. Lower latency (~s)
   *                but requires GCP Pub/Sub setup.
   */
  notification: NotificationSchema.default({ kind: "poll", intervalSeconds: 60 }),
  paths: z.object({
    model: z.string().min(1),
    data: z.string().min(1),
    state: z.string().min(1),
    // Optional: the OAuth token file. Omit it when supplying credentials via
    // the GST_GMAIL_TOKEN env var instead (see gmail/client.ts).
    secrets: z.string().min(1).optional(),
  }),
  logging: z.object({
    level: LogLevel,
  }),
  dryRun: z.boolean(),
});

export type Config = z.infer<typeof ConfigSchema>;
export type NotificationConfig = z.infer<typeof NotificationSchema>;

export const DEFAULT_CONFIG_PATH = "config/config.yml";
export const CONFIG_ENV_VAR = "GST_CONFIG";
