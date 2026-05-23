import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import { registerOpsRoutes, type OpsDeps } from "../../src/ui/routes/ops.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

function deps(overrides: Partial<OpsDeps> = {}): OpsDeps {
  return {
    notificationKind: "pubsub",
    reclassify: async (id) => ({ proposed: [`L_${id}`], alreadyPresent: [], applied: [`L_${id}`] }),
    registerWatch: async () => ({ historyId: "777", expiration: "1700000000000" }),
    ...overrides,
  };
}

async function buildApp(d: OpsDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerOpsRoutes(app, d, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("POST /api/reclassify", () => {
  it("401s without a session", async () => {
    const app = await buildApp(deps());
    const res = await app.inject({
      method: "POST",
      url: "/api/reclassify",
      payload: { messageIds: ["m1"] },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("runs the pipeline per id and returns per-id results", async () => {
    const reclassify = vi.fn(async (id: string) => ({
      proposed: [`L_${id}`],
      alreadyPresent: [],
      applied: [`L_${id}`],
    }));
    const app = await buildApp(deps({ reclassify }));
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/reclassify",
      headers: { cookie },
      payload: { messageIds: ["m1", "m2"] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      results: [
        { messageId: "m1", status: "ok", proposed: ["L_m1"], applied: ["L_m1"] },
        { messageId: "m2", status: "ok", proposed: ["L_m2"], applied: ["L_m2"] },
      ],
    });
    expect(reclassify).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it("reports a per-id error without failing the whole request", async () => {
    const app = await buildApp(
      deps({
        reclassify: async (id) => {
          if (id === "bad") throw new Error("not found");
          return { proposed: [], alreadyPresent: [], applied: [] };
        },
      }),
    );
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/reclassify",
      headers: { cookie },
      payload: { messageIds: ["bad"] },
    });
    expect(res.json()).toEqual({
      results: [{ messageId: "bad", status: "error", error: "not found" }],
    });
    await app.close();
  });
});

describe("POST /api/watch", () => {
  it("registers the watch and returns historyId + expiration (pubsub)", async () => {
    const registerWatch = vi.fn(async () => ({ historyId: "777", expiration: "1700000000000" }));
    const app = await buildApp(deps({ registerWatch }));
    const cookie = await authedCookie(app);

    const res = await app.inject({ method: "POST", url: "/api/watch", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ historyId: "777", expiration: "1700000000000" });
    expect(registerWatch).toHaveBeenCalledOnce();
    await app.close();
  });

  it("409s in poll mode", async () => {
    const app = await buildApp(deps({ notificationKind: "poll" }));
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "POST", url: "/api/watch", headers: { cookie } });
    expect(res.statusCode).toBe(409);
    await app.close();
  });
});
