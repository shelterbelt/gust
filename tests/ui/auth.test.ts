import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import type { UiConfig } from "../../src/ui/config.js";
import {
  SESSION_COOKIE,
  decodeSession,
  encodeSession,
  isAllowed,
  makeRequireSession,
  registerAuth,
  type AuthDeps,
} from "../../src/ui/auth.js";

function config(overrides: Partial<UiConfig> = {}): UiConfig {
  return {
    oauth: {
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://gst.example.com/auth/callback",
    },
    sessionSecret: "s".repeat(32),
    publicUrl: "https://gst.example.com",
    allowedEmails: ["owner@example.com"],
    ...overrides,
  };
}

/** Auth deps with a fake token-exchange + userinfo (no real Google). */
function fakeDeps(email: string, opts: { verified?: boolean; now?: () => number } = {}): AuthDeps {
  return {
    exchangeCode: async () => ({ accessToken: "fake-token" }),
    fetchUserInfo: async () => ({ email, emailVerified: opts.verified ?? true }),
    now: opts.now,
  };
}

/** Build an app with auth + one protected route. */
async function buildApp(cfg: UiConfig, deps: AuthDeps): Promise<FastifyInstance> {
  const app = Fastify();
  await registerAuth(app, cfg, deps);
  app.get("/api/secret", { preHandler: makeRequireSession(cfg) }, async (req) => ({
    email: (req as { session?: { email: string } }).session?.email,
  }));
  await app.ready();
  return app;
}

/** Pull the session cookie value out of a Set-Cookie header. */
function sessionCookieFrom(setCookie: string | string[] | undefined): string {
  const headers = Array.isArray(setCookie) ? setCookie : [setCookie ?? ""];
  const line = headers.find((h) => h.startsWith(`${SESSION_COOKIE}=`)) ?? "";
  return line.split(";")[0] ?? ""; // "gst_session=<signed>"
}

describe("session payload helpers", () => {
  it("round-trips an encoded session", () => {
    const encoded = encodeSession({ email: "a@b.com", exp: 123 });
    expect(decodeSession(encoded)).toEqual({ email: "a@b.com", exp: 123 });
  });

  it("returns null for garbage", () => {
    expect(decodeSession("not-base64-json")).toBeNull();
  });

  it("isAllowed is case-insensitive", () => {
    expect(isAllowed("Owner@Example.com", ["owner@example.com"])).toBe(true);
    expect(isAllowed("intruder@evil.com", ["owner@example.com"])).toBe(false);
  });
});

describe("registerAuth — sign-in flow", () => {
  it("GET /auth/login redirects to Google", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const res = await app.inject({ method: "GET", url: "/auth/login" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("accounts.google.com");
    await app.close();
  });

  it("callback sets a Secure HttpOnly SameSite=Lax session cookie for an allowed email", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");

    const raw = Array.isArray(res.headers["set-cookie"])
      ? res.headers["set-cookie"].join("\n")
      : String(res.headers["set-cookie"]);
    expect(raw).toContain(`${SESSION_COOKIE}=`);
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/Secure/i);
    expect(raw).toMatch(/SameSite=Lax/i);
    await app.close();
  });

  it("callback rejects a non-allowlisted email with 403 and no cookie", async () => {
    const app = await buildApp(config(), fakeDeps("intruder@evil.com"));
    const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    expect(res.statusCode).toBe(403);
    expect(res.headers["set-cookie"]).toBeUndefined();
    await app.close();
  });

  it("callback rejects an unverified email with 403", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com", { verified: false }));
    const res = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe("makeRequireSession — guard", () => {
  it("401s a request with no session cookie", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const res = await app.inject({ method: "GET", url: "/api/secret" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("admits a request carrying a valid session cookie", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const login = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    const cookie = sessionCookieFrom(login.headers["set-cookie"]);

    const res = await app.inject({ method: "GET", url: "/api/secret", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ email: "owner@example.com" });
    await app.close();
  });

  it("401s an expired session", async () => {
    // Issue the cookie as if at the epoch → exp is in 1970, long past.
    const app = await buildApp(config(), fakeDeps("owner@example.com", { now: () => 0 }));
    const login = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    const cookie = sessionCookieFrom(login.headers["set-cookie"]);

    const res = await app.inject({ method: "GET", url: "/api/secret", headers: { cookie } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("401s a tampered cookie (bad signature)", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const login = await app.inject({ method: "GET", url: "/auth/callback?code=x&state=y" });
    const cookie = sessionCookieFrom(login.headers["set-cookie"]);
    const tampered = cookie.slice(0, -3) + "zzz";

    const res = await app.inject({
      method: "GET",
      url: "/api/secret",
      headers: { cookie: tampered },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("logout clears the session cookie", async () => {
    const app = await buildApp(config(), fakeDeps("owner@example.com"));
    const res = await app.inject({ method: "POST", url: "/auth/logout" });
    expect(res.statusCode).toBe(200);
    const raw = String(res.headers["set-cookie"] ?? "");
    expect(raw).toContain(`${SESSION_COOKIE}=`);
    expect(raw).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    await app.close();
  });
});
