/**
 * Google sign-in, session cookie, and the allowlist guard for the ops UI.
 *
 * Flow: `/auth/login` (provided by @fastify/oauth2) redirects to Google;
 * Google redirects back to `/auth/callback`, where we exchange the code for a
 * token, fetch the userinfo, and — only if the email is verified and on the
 * allowlist — issue a signed session cookie. `makeRequireSession` guards every
 * `/api/*` route: 401 without a valid session, 403 if the session's email
 * isn't allowlisted.
 *
 * The session is a stateless signed cookie (@fastify/cookie HMAC) carrying the
 * email + expiry — fine for a single operator, nothing to persist. The token
 * exchange and userinfo fetch are injected (`AuthDeps`) so the flow unit-tests
 * without talking to Google; the defaults wire @fastify/oauth2 + the real
 * userinfo endpoint.
 */
import cookie from "@fastify/cookie";
import oauthPlugin from "@fastify/oauth2";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { UiConfig } from "./config.js";

export const SESSION_COOKIE = "gst_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

export interface SessionPayload {
  readonly email: string;
  /** Epoch ms after which the session is invalid. */
  readonly exp: number;
}

export interface UserInfo {
  readonly email: string;
  readonly emailVerified: boolean;
}

export interface AuthDeps {
  /** Exchange the callback's code for an access token. Defaults to @fastify/oauth2. */
  exchangeCode?: (req: FastifyRequest) => Promise<{ accessToken: string }>;
  /** Fetch the signed-in user's email. Defaults to Google's userinfo endpoint. */
  fetchUserInfo?: (accessToken: string) => Promise<UserInfo>;
  /** Clock seam for tests. */
  now?: () => number;
}

export function encodeSession(payload: SessionPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

export function decodeSession(raw: string): SessionPayload | null {
  try {
    const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      typeof obj === "object" &&
      obj !== null &&
      typeof (obj as SessionPayload).email === "string" &&
      typeof (obj as SessionPayload).exp === "number"
    ) {
      return obj as SessionPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export function isAllowed(email: string, allowedEmails: readonly string[]): boolean {
  return allowedEmails.includes(email.toLowerCase());
}

async function defaultFetchUserInfo(accessToken: string): Promise<UserInfo> {
  const res = await fetch(USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`userinfo fetch failed: ${res.status}`);
  const body = (await res.json()) as { email?: string; email_verified?: boolean };
  return { email: body.email ?? "", emailVerified: body.email_verified === true };
}

export async function registerAuth(
  app: FastifyInstance,
  config: UiConfig,
  deps: AuthDeps = {},
): Promise<void> {
  const now = deps.now ?? Date.now;
  const fetchUserInfo = deps.fetchUserInfo ?? defaultFetchUserInfo;

  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(rateLimit, { global: false });
  await app.register(oauthPlugin, {
    // Name matches @fastify/oauth2's `oauth2<Provider>` FastifyInstance
    // augmentation, so `app.oauth2Google` is typed (OAuth2Namespace).
    name: "oauth2Google",
    scope: ["openid", "email", "profile"],
    credentials: {
      client: { id: config.oauth.clientId, secret: config.oauth.clientSecret },
      // GOOGLE_CONFIGURATION is a static on the plugin export; `typeof oauthPlugin`
      // resolves to the function signature, so reach it through a cast.
      auth: (oauthPlugin as unknown as { GOOGLE_CONFIGURATION: oauthPlugin.ProviderConfiguration })
        .GOOGLE_CONFIGURATION,
    },
    startRedirectPath: "/auth/login",
    callbackUri: config.oauth.redirectUri,
  });

  const exchangeCode =
    deps.exchangeCode ??
    (async (req: FastifyRequest) => {
      const ns = app.oauth2Google;
      if (!ns) throw new Error("oauth2Google decorator not initialised");
      const result = await ns.getAccessTokenFromAuthorizationCodeFlow(req);
      return { accessToken: result.token.access_token };
    });

  app.get(
    "/auth/callback",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { accessToken } = await exchangeCode(req);
      const info = await fetchUserInfo(accessToken);
      if (!info.emailVerified || !isAllowed(info.email, config.allowedEmails)) {
        return reply.code(403).send({ error: "not authorized" });
      }
      const session = encodeSession({
        email: info.email.toLowerCase(),
        exp: now() + SESSION_TTL_MS,
      });
      reply.setCookie(SESSION_COOKIE, session, {
        signed: true,
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: SESSION_TTL_MS / 1000,
      });
      return reply.redirect("/");
    },
  );

  app.post("/auth/logout", async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.send({ ok: true });
  });
}

export interface SessionRequest extends FastifyRequest {
  session?: SessionPayload;
}

/** preHandler guarding /api/* routes against unauthenticated/non-allowlisted access. */
export function makeRequireSession(config: UiConfig, now: () => number = Date.now) {
  return async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw) {
      await reply.code(401).send({ error: "unauthenticated" });
      return;
    }
    const unsigned = req.unsignCookie(raw);
    if (!unsigned.valid || unsigned.value == null) {
      await reply.code(401).send({ error: "unauthenticated" });
      return;
    }
    const session = decodeSession(unsigned.value);
    if (!session || session.exp < now()) {
      await reply.code(401).send({ error: "session expired" });
      return;
    }
    if (!isAllowed(session.email, config.allowedEmails)) {
      await reply.code(403).send({ error: "not authorized" });
      return;
    }
    (req as SessionRequest).session = session;
  };
}
