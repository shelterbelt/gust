import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ObjectStore } from "../../src/cloud/objectStore.js";
import { loadConfig, loadConfigResolved } from "../../src/config/load.js";

const VALID_YAML = `
gmail:
  account: user@example.com

notification:
  kind: pubsub
  projectId: my-project
  topic: gmail-watch
  subscription: gmail-watch-pull

paths:
  model: models/current.json
  data: data
  state: data/state
  secrets: secrets/gmail-token.json

logging:
  level: info

dryRun: false
`;

const POLL_YAML = `
gmail:
  account: user@example.com

notification:
  kind: poll
  intervalSeconds: 30

paths:
  model: models/current.json
  data: data
  state: data/state
  secrets: secrets/gmail-token.json

logging:
  level: info

dryRun: false
`;

describe("loadConfig", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-config-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeConfig(yaml: string): string {
    const p = join(tmpDir, "config.yml");
    writeFileSync(p, yaml);
    return p;
  }

  it("loads a valid config file", () => {
    const p = writeConfig(VALID_YAML);
    const config = loadConfig(p);

    expect(config.gmail.account).toBe("user@example.com");
    expect(config.notification.kind).toBe("pubsub");
    if (config.notification.kind === "pubsub") {
      expect(config.notification.projectId).toBe("my-project");
      expect(config.notification.topic).toBe("gmail-watch");
      expect(config.notification.subscription).toBe("gmail-watch-pull");
    }
    expect(config.paths.model).toBe("models/current.json");
    expect(config.paths.data).toBe("data");
    expect(config.paths.state).toBe("data/state");
    expect(config.paths.secrets).toBe("secrets/gmail-token.json");
    expect(config.logging.level).toBe("info");
    expect(config.dryRun).toBe(false);
  });

  it("loads the committed example config", () => {
    const config = loadConfig("config/config.example.yml");
    expect(config.gmail.account).toBeTruthy();
    expect(config.notification.kind).toBe("poll");
    expect(config.paths.model).toBeTruthy();
  });

  it("defaults notification to poll/60s when the block is omitted", () => {
    const p = writeConfig(VALID_YAML.replace(/notification:[\s\S]*?subscription: gmail-watch-pull\n/, ""));
    const config = loadConfig(p);
    expect(config.notification.kind).toBe("poll");
    if (config.notification.kind === "poll") {
      expect(config.notification.intervalSeconds).toBe(60);
    }
  });

  it("loads a config without paths.secrets (credentials supplied via env)", () => {
    const p = writeConfig(VALID_YAML.replace("\n  secrets: secrets/gmail-token.json", ""));
    const config = loadConfig(p);
    expect(config.paths.secrets).toBeUndefined();
    expect(config.paths.model).toBe("models/current.json");
  });

  it("loads a polling-mode config", () => {
    const p = writeConfig(POLL_YAML);
    const config = loadConfig(p);
    expect(config.notification.kind).toBe("poll");
    if (config.notification.kind === "poll") {
      expect(config.notification.intervalSeconds).toBe(30);
    }
  });

  it("throws a clear error when the file does not exist", () => {
    expect(() => loadConfig(join(tmpDir, "missing.yml"))).toThrow(/config file/i);
  });

  it("throws a clear error on invalid YAML", () => {
    const p = writeConfig('key: "unclosed string');
    expect(() => loadConfig(p)).toThrow(/yaml/i);
  });

  it("throws a clear error naming the missing field by dotted path", () => {
    const p = writeConfig(VALID_YAML.replace("subscription: gmail-watch-pull", ""));
    expect(() => loadConfig(p)).toThrow(/notification\.subscription/);
  });

  it("throws a clear error when logging.level is not one of the allowed values", () => {
    const p = writeConfig(VALID_YAML.replace("level: info", "level: trace"));
    expect(() => loadConfig(p)).toThrow(/logging\.level/);
  });

  it("throws a clear error when dryRun is not a boolean", () => {
    const p = writeConfig(VALID_YAML.replace("dryRun: false", "dryRun: yes-please"));
    expect(() => loadConfig(p)).toThrow(/dryRun/);
  });

  it("uses GST_CONFIG env var when no path argument is passed", () => {
    const p = writeConfig(VALID_YAML);
    const oldEnv = process.env.GST_CONFIG;
    process.env.GST_CONFIG = p;
    try {
      const config = loadConfig();
      expect(config.gmail.account).toBe("user@example.com");
    } finally {
      if (oldEnv === undefined) delete process.env.GST_CONFIG;
      else process.env.GST_CONFIG = oldEnv;
    }
  });

  // ---- loadConfigResolved: gs:// source -----------------------------------

  it("loadConfigResolved reads a local path without touching the store", async () => {
    const p = writeConfig(VALID_YAML);
    const throwingStore: ObjectStore = {
      async download() {
        throw new Error("store should not be used for a local path");
      },
      async getGeneration() {
        return "1";
      },
    };
    const config = await loadConfigResolved(p, throwingStore);
    expect(config.gmail.account).toBe("user@example.com");
  });

  it("loadConfigResolved downloads a gs:// config then parses it", async () => {
    const downloads: string[] = [];
    const store: ObjectStore = {
      async download(loc, destPath) {
        downloads.push(`${loc.bucket}/${loc.object}`);
        writeFileSync(destPath, VALID_YAML);
      },
      async getGeneration() {
        return "1";
      },
    };
    const config = await loadConfigResolved("gs://gst-artifacts/config/config.yml", store);
    expect(downloads).toEqual(["gst-artifacts/config/config.yml"]);
    expect(config.gmail.account).toBe("user@example.com");
    expect(config.notification.kind).toBe("pubsub");
  });

  it("loadConfigResolved downloads an s3:// config then parses it", async () => {
    const downloads: string[] = [];
    const store: ObjectStore = {
      async download(loc, destPath) {
        downloads.push(`${loc.bucket}/${loc.object}`);
        writeFileSync(destPath, VALID_YAML);
      },
      async getGeneration() {
        return "1";
      },
    };
    const config = await loadConfigResolved("s3://gst-artifacts/config/config.yml", store);
    expect(downloads).toEqual(["gst-artifacts/config/config.yml"]);
    expect(config.gmail.account).toBe("user@example.com");
  });

  it("reports every validation problem in one message when multiple fields are bad", () => {
    const bad = `
gmail:
  account: user@example.com

notification:
  kind: pubsub
  projectId: 123
  topic: ""
  subscription: gmail-watch-pull

paths:
  model: models/current.json
  data: data
  state: data/state
  secrets: secrets/gmail-token.json

logging:
  level: info

dryRun: false
`;
    const p = writeConfig(bad);
    expect(() => loadConfig(p)).toThrow(
      /notification\.projectId.*notification\.topic|notification\.topic.*notification\.projectId/s,
    );
  });
});
