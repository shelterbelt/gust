import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mountUi } from "../../src/ui/app.js";

describe("mountUi", () => {
  let distDir: string;

  beforeEach(() => {
    distDir = mkdtempSync(join(tmpdir(), "gst-web-"));
    mkdirSync(join(distDir, "assets"), { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<!doctype html><title>spa</title>");
    writeFileSync(join(distDir, "assets", "app.js"), "console.log('app')");
  });

  afterEach(() => {
    rmSync(distDir, { recursive: true, force: true });
  });

  it("serves index.html at the root", async () => {
    const app = Fastify();
    await mountUi(app, { distDir });

    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>spa</title>");
    await app.close();
  });

  it("serves built static assets", async () => {
    const app = Fastify();
    await mountUi(app, { distDir });

    const res = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("console.log");
    await app.close();
  });

  it("falls back to index.html for client-side routes (deep links)", async () => {
    const app = Fastify();
    await mountUi(app, { distDir });

    const res = await app.inject({ method: "GET", url: "/dashboard" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>spa</title>");
    await app.close();
  });

  it("does not hijack /api or /auth — those 404 as JSON, not the SPA", async () => {
    const app = Fastify();
    await mountUi(app, { distDir });

    const res = await app.inject({ method: "GET", url: "/api/unknown" });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("<title>spa</title>");
    await app.close();
  });

  it("leaves an app without mountUi with no root route (UI-disabled default)", async () => {
    const app = Fastify();
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
