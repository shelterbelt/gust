import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";

import { downloadObject, isObjectUri, type ObjectStore } from "../cloud/objectStore.js";
import {
  CONFIG_ENV_VAR,
  ConfigSchema,
  DEFAULT_CONFIG_PATH,
  type Config,
} from "./types.js";

/**
 * Resolve a config source to a local path. An `s3://…` source (passed directly
 * or via GST_CONFIG) is downloaded to a temp file and that path is returned;
 * a local path is returned unchanged. This is what lets a deploy ship config
 * in a bucket and reconfigure by reuploading + restarting — no image rebuild.
 */
export async function resolveConfigSource(
  source?: string,
  store?: ObjectStore,
): Promise<string> {
  const chosen = source ?? process.env[CONFIG_ENV_VAR] ?? DEFAULT_CONFIG_PATH;
  if (!isObjectUri(chosen)) return chosen;
  const dest = join(tmpdir(), "gst-config.yml");
  await downloadObject(chosen, dest, store);
  return dest;
}

/** Async config load that first resolves an `s3://` source to a local file. */
export async function loadConfigResolved(
  source?: string,
  store?: ObjectStore,
): Promise<Config> {
  return loadConfig(await resolveConfigSource(source, store));
}

export function loadConfig(path?: string): Config {
  const resolvedPath = path ?? process.env[CONFIG_ENV_VAR] ?? DEFAULT_CONFIG_PATH;

  let raw: string;
  try {
    raw = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const cause = (err as NodeJS.ErrnoException).code === "ENOENT" ? "not found" : "unreadable";
    throw new Error(`Config file at ${resolvedPath} is ${cause}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const message = err instanceof YAMLParseError ? err.message : String(err);
    throw new Error(`Config file at ${resolvedPath} contains invalid YAML: ${message}`);
  }

  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(formatZodError(resolvedPath, result.error));
  }
  return result.data;
}

function formatZodError(path: string, error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `  - ${field}: ${issue.message}`;
  });
  return `Config file at ${path} is invalid:\n${issues.join("\n")}`;
}
