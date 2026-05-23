import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import { DryRunState } from "../../src/ui/overrides.js";
import { registerSettingsRoutes, type SettingsDeps } from "../../src/ui/routes/settings.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

async function buildApp(deps: SettingsDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerSettingsRoutes(app, deps, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("settings routes", () => {
  it("GET /api/settings returns the current dryRun", async () => {
    const state = new DryRunState(true);
    const app = await buildApp({ dryRun: state, setDryRun: async () => {} });
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/settings", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dryRun: true });
    await app.close();
  });

  it("GET /api/settings 401s without a session", async () => {
    const app = await buildApp({ dryRun: new DryRunState(true), setDryRun: async () => {} });
    expect((await app.inject({ method: "GET", url: "/api/settings" })).statusCode).toBe(401);
    await app.close();
  });

  it("PUT /api/settings/dry-run updates and persists", async () => {
    const state = new DryRunState(true);
    const setDryRun = vi.fn(async (v: boolean) => {
      state.set(v);
    });
    const app = await buildApp({ dryRun: state, setDryRun });
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "PUT",
      url: "/api/settings/dry-run",
      headers: { cookie },
      payload: { dryRun: false },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dryRun: false });
    expect(setDryRun).toHaveBeenCalledWith(false);
    expect(state.get()).toBe(false);
    await app.close();
  });

  it("PUT rejects a non-boolean body with 400", async () => {
    const setDryRun = vi.fn(async () => {});
    const app = await buildApp({ dryRun: new DryRunState(true), setDryRun });
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "PUT",
      url: "/api/settings/dry-run",
      headers: { cookie },
      payload: { dryRun: "nope" },
    });
    expect(res.statusCode).toBe(400);
    expect(setDryRun).not.toHaveBeenCalled();
    await app.close();
  });

  it("PUT 401s without a session", async () => {
    const app = await buildApp({ dryRun: new DryRunState(true), setDryRun: async () => {} });
    const res = await app.inject({
      method: "PUT",
      url: "/api/settings/dry-run",
      payload: { dryRun: false },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
