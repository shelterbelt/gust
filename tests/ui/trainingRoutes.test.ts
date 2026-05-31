import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import type { EvalMetrics } from "../../src/ui/training/eval.js";
import { registerEvalRoutes, registerRunsRoutes, type RunsDeps } from "../../src/ui/routes/training.js";
import type { TrainingRun } from "../../src/ui/training/runs.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

async function buildApp(readEval: () => Promise<EvalMetrics | null>): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  const guard = makeRequireSession(cfg);
  registerEvalRoutes(app, { readEval }, guard);
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("GET /api/training/eval", () => {
  it("401s without a session", async () => {
    const app = await buildApp(async () => ({ micro_f1: 0.8, macro_f1: 0.7 }));
    expect((await app.inject({ method: "GET", url: "/api/training/eval" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns the eval metrics", async () => {
    const app = await buildApp(async () => ({ micro_f1: 0.9, macro_f1: 0.8 }));
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/eval", headers: { cookie } });
    expect(res.json()).toEqual({ eval: { micro_f1: 0.9, macro_f1: 0.8 } });
    await app.close();
  });

  it("returns { eval: null } when there are no metrics", async () => {
    const app = await buildApp(async () => null);
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/eval", headers: { cookie } });
    expect(res.json()).toEqual({ eval: null });
    await app.close();
  });
});

const RUN: TrainingRun = {
  id: "20260530t000000-0001-train",
  operation: "train",
  version: "20260530",
  status: "succeeded",
  started_at: "2026-05-30T00:00:00",
  finished_at: "2026-05-30T00:05:00",
};

async function buildRunsApp(deps: RunsDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerRunsRoutes(app, deps, makeRequireSession(cfg));
  await app.ready();
  return app;
}

describe("GET /api/training/runs", () => {
  it("401s without a session", async () => {
    const app = await buildRunsApp({ listRuns: async () => [RUN], readRunLog: async () => null });
    expect((await app.inject({ method: "GET", url: "/api/training/runs" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns the run list", async () => {
    const app = await buildRunsApp({ listRuns: async () => [RUN], readRunLog: async () => null });
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/runs", headers: { cookie } });
    expect(res.json()).toEqual({ runs: [RUN] });
    await app.close();
  });
});

describe("GET /api/training/runs/:id/log", () => {
  it("returns the log when present", async () => {
    const app = await buildRunsApp({ listRuns: async () => [], readRunLog: async () => "the log" });
    const cookie = await authedCookie(app);
    const res = await app.inject({
      method: "GET",
      url: `/api/training/runs/${RUN.id}/log`,
      headers: { cookie },
    });
    expect(res.json()).toEqual({ log: "the log" });
    await app.close();
  });

  it("404s when the log is missing", async () => {
    const app = await buildRunsApp({ listRuns: async () => [], readRunLog: async () => null });
    const cookie = await authedCookie(app);
    const res = await app.inject({
      method: "GET",
      url: `/api/training/runs/${RUN.id}/log`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
