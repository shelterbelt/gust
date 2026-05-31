import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import type {
  AssessmentDetail,
  QueryParams,
  QueryResult,
} from "../../src/ui/assessments/store.js";
import { registerAssessmentsRoutes, type AssessmentsDeps } from "../../src/ui/routes/assessments.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

const PAGE: QueryResult = {
  entries: [
    {
      id: 2,
      messageId: "m2",
      assessedAt: "2026-05-25T12:00:00.000Z",
      source: "poll",
      modelVersion: 7,
      dryRun: true,
      subject: "Hello",
      sender: "a@b.com",
      proposed: ["Label_1"],
      applied: [],
    },
  ],
  nextCursor: "2026-05-25T12:00:00.000Z|2",
};

const DETAIL: AssessmentDetail = {
  id: 2,
  messageId: "m2",
  assessedAt: "2026-05-25T12:00:00.000Z",
  source: "poll",
  modelVersion: 7,
  dryRun: true,
  subject: "Hello",
  sender: "a@b.com",
  proposed: ["Label_1"],
  applied: [],
  alreadyPresent: [],
  scores: [{ labelId: "Label_1", labelName: "Work", score: 0.9, threshold: 0.5, applied: true }],
};

function buildDeps(
  query: (p: QueryParams) => QueryResult = () => PAGE,
  history: (id: string) => AssessmentDetail[] = () => [DETAIL],
): {
  deps: AssessmentsDeps;
  calls: QueryParams[];
  historyCalls: string[];
} {
  const calls: QueryParams[] = [];
  const historyCalls: string[] = [];
  return {
    calls,
    historyCalls,
    deps: {
      store: {
        query: (p: QueryParams = {}) => {
          calls.push(p);
          return query(p);
        },
        historyForMessage: (id: string) => {
          historyCalls.push(id);
          return history(id);
        },
      },
    },
  };
}

async function buildApp(deps: AssessmentsDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerAssessmentsRoutes(app, deps, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("GET /api/assessments", () => {
  it("401s without a session", async () => {
    const { deps } = buildDeps();
    const app = await buildApp(deps);
    expect((await app.inject({ method: "GET", url: "/api/assessments" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns the store page when authed", async () => {
    const { deps } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/assessments", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(PAGE);
    await app.close();
  });

  it("parses and forwards filters to the store", async () => {
    const { deps, calls } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);
    await app.inject({
      method: "GET",
      url: "/api/assessments?limit=10&before=cur|5&q=acme&label=Label_1&source=reclassify&dryRun=false",
      headers: { cookie },
    });
    expect(calls[0]).toEqual({
      limit: 10,
      before: "cur|5",
      q: "acme",
      label: "Label_1",
      source: "reclassify",
      dryRun: false,
    });
    await app.close();
  });

  it("drops an invalid source and omits absent filters", async () => {
    const { deps, calls } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);
    await app.inject({
      method: "GET",
      url: "/api/assessments?source=bogus",
      headers: { cookie },
    });
    expect(calls[0]).toEqual({
      limit: undefined,
      before: undefined,
      q: undefined,
      label: undefined,
      source: undefined,
      dryRun: undefined,
    });
    await app.close();
  });
});

describe("GET /api/assessments/:messageId", () => {
  it("401s without a session", async () => {
    const { deps } = buildDeps();
    const app = await buildApp(deps);
    expect((await app.inject({ method: "GET", url: "/api/assessments/m2" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns the message's assessment events when authed", async () => {
    const { deps, historyCalls } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/assessments/m2", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ events: [DETAIL] });
    expect(historyCalls).toEqual(["m2"]);
    await app.close();
  });
});
