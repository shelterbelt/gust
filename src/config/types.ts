import { z } from "zod";

export const LogLevel = z.enum(["debug", "info", "warn", "error"]);

export const ConfigSchema = z.object({
  gmail: z.object({
    account: z.string().min(1),
  }),
  pubsub: z.object({
    projectId: z.string().min(1),
    topic: z.string().min(1),
    subscription: z.string().min(1),
  }),
  paths: z.object({
    model: z.string().min(1),
    data: z.string().min(1),
    state: z.string().min(1),
    secrets: z.string().min(1),
  }),
  logging: z.object({
    level: LogLevel,
  }),
  dryRun: z.boolean(),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG_PATH = "config/config.yml";
export const CONFIG_ENV_VAR = "GST_CONFIG";
