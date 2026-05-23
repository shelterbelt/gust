import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import type { HealthSnapshot } from "../../src/server.js";
import { ActivityBuffer } from "../../src/ui/activity.js";
import { registerAuth, makeRequireSession, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import { registerHealthRoutes, type UiHealthDeps } from "../../src/ui/routes/health.js";

const SNAPSHOT: HealthSnapshot = {
  ok: true,
  modelVersion: 7,
  lastHistoryId: "12345",
  lastProcessedAt: "2026-05-22T00:00:00.000Z",
};

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

function healthDeps(activity = new ActivityBuffer()): UiHealthDeps {
  return {
    snapshot: async () => SNAPSHOT,
    notificationKind: "pubsub",
    dryRun: () => true,
    activity,
  };
}

/** App with auth + the guarded health route. */
async function buildApp(deps: UiHealthDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerHealthRoutes(app, deps, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const setCookie = res.headers["set-cookie"];
  const headers = Array.isArray(setCookie) ? setCookie : [String(setCookie)];
  const line = headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "";
  return line.split(";")[0] ?? "";
}

describe("GET /api/health", () => {
  it("401s without a session", async () => {
    const app = await buildApp(healthDeps());
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns the snapshot merged with UI fields when authed", async () => {
    const activity = new ActivityBuffer();
    activity.record({
      messageId: "m1",
      modelVersion: 7,
      proposed: ["Label_1"],
      applied: [],
      dryRun: true,
      at: "2026-05-22T00:01:00.000Z",
    });
    const app = await buildApp(healthDeps(activity));
    const cookie = await authedCookie(app);

    const res = await app.inject({ method: "GET", url: "/api/health", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      modelVersion: 7,
      lastHistoryId: "12345",
      lastProcessedAt: "2026-05-22T00:00:00.000Z",
      notificationKind: "pubsub",
      dryRun: true,
      recentActivity: [
        {
          messageId: "m1",
          modelVersion: 7,
          proposed: ["Label_1"],
          applied: [],
          dryRun: true,
          at: "2026-05-22T00:01:00.000Z",
        },
      ],
    });
    await app.close();
  });
});
