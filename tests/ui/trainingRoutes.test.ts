import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import type { EvalMetrics } from "../../src/ui/training/eval.js";
import type { TrainerControl, TrainingRun } from "../../src/ui/training/trainerControl.js";
import { registerEvalRoutes, registerTrainingControlRoutes } from "../../src/ui/routes/training.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

const RUN_ACTIVE: TrainingRun = {
  name: "gst-trainer-manual-1",
  active: true,
  succeeded: false,
  failed: false,
  startTime: "2026-05-23T00:00:00Z",
  completionTime: null,
};

interface Deps {
  control: TrainerControl;
  readEval: () => Promise<EvalMetrics | null>;
}

function deps(overrides: Partial<Deps> = {}): Deps {
  return {
    control: {
      createRun: vi.fn(async () => ({ name: "gst-trainer-manual-new" })),
      listRuns: vi.fn(async () => []),
    },
    readEval: async () => ({ micro_f1: 0.8, macro_f1: 0.7 }),
    ...overrides,
  };
}

async function buildApp(d: Deps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  const guard = makeRequireSession(cfg);
  registerTrainingControlRoutes(app, { control: d.control }, guard);
  registerEvalRoutes(app, { readEval: d.readEval }, guard);
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("POST /api/training/run", () => {
  it("401s without a session", async () => {
    const app = await buildApp(deps());
    expect((await app.inject({ method: "POST", url: "/api/training/run" })).statusCode).toBe(401);
    await app.close();
  });

  it("creates a run when none is active", async () => {
    const createRun = vi.fn(async () => ({ name: "gst-trainer-manual-new" }));
    const app = await buildApp(deps({ control: { createRun, listRuns: async () => [] } }));
    const cookie = await authedCookie(app);

    const res = await app.inject({ method: "POST", url: "/api/training/run", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "gst-trainer-manual-new" });
    expect(createRun).toHaveBeenCalledOnce();
    await app.close();
  });

  it("409s when a run is already active and does not create another", async () => {
    const createRun = vi.fn(async () => ({ name: "x" }));
    const app = await buildApp(deps({ control: { createRun, listRuns: async () => [RUN_ACTIVE] } }));
    const cookie = await authedCookie(app);

    const res = await app.inject({ method: "POST", url: "/api/training/run", headers: { cookie } });
    expect(res.statusCode).toBe(409);
    expect(createRun).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("GET /api/training/status", () => {
  it("returns the mapped runs", async () => {
    const app = await buildApp(deps({ control: { createRun: vi.fn(), listRuns: async () => [RUN_ACTIVE] } }));
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/status", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ runs: [RUN_ACTIVE] });
    await app.close();
  });
});

describe("GET /api/training/eval", () => {
  it("returns the eval metrics", async () => {
    const app = await buildApp(deps({ readEval: async () => ({ micro_f1: 0.9, macro_f1: 0.8 }) }));
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/eval", headers: { cookie } });
    expect(res.json()).toEqual({ eval: { micro_f1: 0.9, macro_f1: 0.8 } });
    await app.close();
  });

  it("returns { eval: null } when there are no metrics", async () => {
    const app = await buildApp(deps({ readEval: async () => null }));
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/training/eval", headers: { cookie } });
    expect(res.json()).toEqual({ eval: null });
    await app.close();
  });
});
