import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import type { GmailMessage, MessageRef } from "../../src/gmail/types.js";
import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import { registerMessagesRoutes, type MessagesDeps } from "../../src/ui/routes/messages.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

function metaMessage(id: string): GmailMessage {
  return {
    id,
    threadId: `t-${id}`,
    internalDate: "1716638400000",
    payload: {
      headers: [
        { name: "Subject", value: `Subject ${id}` },
        { name: "From", value: `Sender ${id} <s${id}@x.com>` },
      ],
    },
  };
}

function buildDeps(
  overrides: {
    search?: (q: string, max: number) => Promise<MessageRef[]>;
    assessed?: (id: string) => boolean;
  } = {},
): { deps: MessagesDeps; searchCalls: { q: string; max: number }[]; getCalls: string[] } {
  const searchCalls: { q: string; max: number }[] = [];
  const getCalls: string[] = [];
  return {
    searchCalls,
    getCalls,
    deps: {
      gmail: {
        searchMessages: async (q: string, max: number) => {
          searchCalls.push({ q, max });
          return overrides.search
            ? overrides.search(q, max)
            : [{ id: "a", threadId: "t-a" }];
        },
        getMessage: async (id: string) => {
          getCalls.push(id);
          return metaMessage(id);
        },
      },
      store: { hasMessage: overrides.assessed ?? (() => false) },
    },
  };
}

async function buildApp(deps: MessagesDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerMessagesRoutes(app, deps, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("GET /api/messages/search", () => {
  it("401s without a session", async () => {
    const { deps } = buildDeps();
    const app = await buildApp(deps);
    expect((await app.inject({ method: "GET", url: "/api/messages/search?q=x" })).statusCode).toBe(
      401,
    );
    await app.close();
  });

  it("returns enriched results with the assessed flag", async () => {
    const { deps } = buildDeps({
      search: async () => [
        { id: "a", threadId: "t-a" },
        { id: "b", threadId: "t-b" },
      ],
      assessed: (id) => id === "a",
    });
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "GET",
      url: "/api/messages/search?q=from:acme",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      results: [
        {
          messageId: "a",
          threadId: "t-a",
          subject: "Subject a",
          sender: "Sender a <sa@x.com>",
          date: "1716638400000",
          assessed: true,
        },
        {
          messageId: "b",
          threadId: "t-b",
          subject: "Subject b",
          sender: "Sender b <sb@x.com>",
          date: "1716638400000",
          assessed: false,
        },
      ],
    });
    await app.close();
  });

  it("still returns a result when one metadata fetch fails", async () => {
    const deps: MessagesDeps = {
      gmail: {
        searchMessages: async () => [
          { id: "ok", threadId: "t-ok" },
          { id: "bad", threadId: "t-bad" },
        ],
        getMessage: async (id: string) => {
          if (id === "bad") throw new Error("gmail 500");
          return metaMessage(id);
        },
      },
      store: { hasMessage: () => false },
    };
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "GET",
      url: "/api/messages/search?q=x",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as { results: { messageId: string; subject?: string }[] };
    expect(results.map((r) => r.messageId)).toEqual(["ok", "bad"]);
    // The failed one still surfaces (assessable), just without metadata.
    expect(results.find((r) => r.messageId === "bad")?.subject).toBeUndefined();
    expect(results.find((r) => r.messageId === "ok")?.subject).toBe("Subject ok");
    await app.close();
  });

  it("short-circuits a blank query without hitting Gmail", async () => {
    const { deps, searchCalls } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "GET",
      url: "/api/messages/search?q=%20",
      headers: { cookie },
    });
    expect(res.json()).toEqual({ results: [] });
    expect(searchCalls).toHaveLength(0);
    await app.close();
  });

  it("clamps max to the allowed ceiling", async () => {
    const { deps, searchCalls } = buildDeps();
    const app = await buildApp(deps);
    const cookie = await authedCookie(app);

    await app.inject({
      method: "GET",
      url: "/api/messages/search?q=x&max=9999",
      headers: { cookie },
    });
    expect(searchCalls[0]!.max).toBe(50);
    await app.close();
  });
});
