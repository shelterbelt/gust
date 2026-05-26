import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import { registerLabelsRoutes, type LabelOption } from "../../src/ui/routes/labels.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

const LABELS: LabelOption[] = [
  { labelId: "Label_1", labelName: "Receipts" },
  { labelId: "Label_2", labelName: "Work" },
];

async function buildApp(): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerLabelsRoutes(app, { listLabels: async () => LABELS }, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("GET /api/labels", () => {
  it("401s without a session", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: "GET", url: "/api/labels" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns the model's label options when authed", async () => {
    const app = await buildApp();
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/labels", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ labels: LABELS });
    await app.close();
  });
});
