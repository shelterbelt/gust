import { readFileSync } from "node:fs";

import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";

import {
  CONFIG_ENV_VAR,
  ConfigSchema,
  DEFAULT_CONFIG_PATH,
  type Config,
} from "./types.js";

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
