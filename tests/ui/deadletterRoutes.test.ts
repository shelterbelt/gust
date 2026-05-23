import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { makeRequireSession, registerAuth, SESSION_COOKIE } from "../../src/ui/auth.js";
import type { UiConfig } from "../../src/ui/config.js";
import type { DeadletterEntry } from "../../src/ui/deadletter.js";
import { registerDeadletterRoutes, type DeadletterDeps } from "../../src/ui/routes/deadletter.js";

function uiConfig(): UiConfig {
  return {
    oauth: { clientId: "id", clientSecret: "secret", redirectUri: "https://h/auth/callback" },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://h",
    allowedEmails: ["owner@example.com"],
  };
}

const POLL_ENTRY: DeadletterEntry = {
  id: "id-poll",
  at: "2026-05-22T00:00:00.000Z",
  source: "poll",
  kind: "permanent",
  gmailMessageId: "gmail-1",
  error: "boom",
  retryable: true,
};

const PUBSUB_ENTRY: DeadletterEntry = {
  id: "id-pubsub",
  at: "2026-05-22T00:01:00.000Z",
  source: "pubsub",
  kind: "permanent",
  historyId: "999",
  error: "history failed",
  retryable: true,
};

const INVALID_ENTRY: DeadletterEntry = {
  id: "id-invalid",
  at: "2026-05-22T00:02:00.000Z",
  source: "pubsub",
  kind: "invalid_payload",
  error: "bad json",
  retryable: false,
};

function deps(overrides: Partial<DeadletterDeps> = {}): DeadletterDeps {
  return {
    store: { list: async () => [POLL_ENTRY], remove: async () => 0 },
    retryGmailMessage: vi.fn(async () => {}),
    retryNotification: vi.fn(async () => {}),
    ...overrides,
  };
}

async function buildApp(d: DeadletterDeps): Promise<FastifyInstance> {
  const cfg = uiConfig();
  const app = Fastify();
  await registerAuth(app, cfg, {
    exchangeCode: async () => ({ accessToken: "t" }),
    fetchUserInfo: async () => ({ email: "owner@example.com", emailVerified: true }),
  });
  registerDeadletterRoutes(app, d, makeRequireSession(cfg));
  await app.ready();
  return app;
}

async function authedCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
  const sc = res.headers["set-cookie"];
  const headers = Array.isArray(sc) ? sc : [String(sc)];
  return (headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "").split(";")[0] ?? "";
}

describe("GET /api/deadletter", () => {
  it("401s without a session", async () => {
    const app = await buildApp(deps());
    expect((await app.inject({ method: "GET", url: "/api/deadletter" })).statusCode).toBe(401);
    await app.close();
  });

  it("returns normalized entries when authed", async () => {
    const app = await buildApp(deps());
    const cookie = await authedCookie(app);
    const res = await app.inject({ method: "GET", url: "/api/deadletter", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ entries: [POLL_ENTRY] });
    await app.close();
  });
});

describe("POST /api/deadletter/retry", () => {
  it("401s without a session", async () => {
    const app = await buildApp(deps());
    const res = await app.inject({ method: "POST", url: "/api/deadletter/retry", payload: { ids: [] } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("retries a poller entry via runPipeline and removes it", async () => {
    const removed: string[][] = [];
    const retryGmailMessage = vi.fn(async () => {});
    const app = await buildApp(
      deps({
        store: { list: async () => [POLL_ENTRY], remove: async (ids) => (removed.push([...ids]), ids.length) },
        retryGmailMessage,
      }),
    );
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/deadletter/retry",
      headers: { cookie },
      payload: { ids: ["id-poll"] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcomes: [{ id: "id-poll", status: "retried" }], removed: 1 });
    expect(retryGmailMessage).toHaveBeenCalledWith("gmail-1");
    expect(removed).toEqual([["id-poll"]]);
    await app.close();
  });

  it("retries a pubsub notification entry via processNotification", async () => {
    const retryNotification = vi.fn(async () => {});
    const app = await buildApp(
      deps({
        store: { list: async () => [PUBSUB_ENTRY], remove: async () => 1 },
        retryNotification,
      }),
    );
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/deadletter/retry",
      headers: { cookie },
      payload: { ids: ["id-pubsub"] },
    });
    expect(res.json()).toEqual({ outcomes: [{ id: "id-pubsub", status: "retried" }], removed: 1 });
    expect(retryNotification).toHaveBeenCalledWith("999");
    await app.close();
  });

  it("reports invalid_payload as not_retryable and keeps it", async () => {
    const remove = vi.fn(async () => 0);
    const app = await buildApp(
      deps({ store: { list: async () => [INVALID_ENTRY], remove } }),
    );
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/deadletter/retry",
      headers: { cookie },
      payload: { ids: ["id-invalid"] },
    });
    expect(res.json()).toEqual({
      outcomes: [{ id: "id-invalid", status: "not_retryable" }],
      removed: 0,
    });
    expect(remove).not.toHaveBeenCalled();
    await app.close();
  });

  it("reports a failed retry and does not remove the entry", async () => {
    const remove = vi.fn(async () => 0);
    const app = await buildApp(
      deps({
        store: { list: async () => [POLL_ENTRY], remove },
        retryGmailMessage: async () => {
          throw new Error("gmail down");
        },
      }),
    );
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/deadletter/retry",
      headers: { cookie },
      payload: { ids: ["id-poll"] },
    });
    expect(res.json()).toEqual({
      outcomes: [{ id: "id-poll", status: "failed", error: "gmail down" }],
      removed: 0,
    });
    expect(remove).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /api/deadletter/discard", () => {
  it("removes the given ids", async () => {
    const remove = vi.fn(async (ids: readonly string[]) => ids.length);
    const app = await buildApp(deps({ store: { list: async () => [], remove } }));
    const cookie = await authedCookie(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/deadletter/discard",
      headers: { cookie },
      payload: { ids: ["id-poll", "id-pubsub"] },
    });
    expect(res.json()).toEqual({ removed: 2 });
    expect(remove).toHaveBeenCalledWith(["id-poll", "id-pubsub"]);
    await app.close();
  });
});
