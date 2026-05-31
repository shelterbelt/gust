import { describe, expect, it } from "vitest";

import { loadUiConfig } from "../../src/ui/config.js";

const DEFAULTS = { defaultAllowedEmails: ["owner@example.com"] };

/** A complete, valid enabled-UI environment. */
function fullEnv(): NodeJS.ProcessEnv {
  return {
    GST_UI_ENABLED: "true",
    GST_UI_OAUTH_CLIENT_ID: "client-id-123",
    GST_UI_OAUTH_CLIENT_SECRET: "client-secret-456",
    GST_UI_SESSION_SECRET: "x".repeat(32),
    GST_UI_PUBLIC_URL: "https://gst.example.com",
  };
}

describe("loadUiConfig", () => {
  it("returns null when GST_UI_ENABLED is unset", () => {
    expect(loadUiConfig({}, DEFAULTS)).toBeNull();
  });

  it("returns null when GST_UI_ENABLED is not 'true'", () => {
    expect(loadUiConfig({ GST_UI_ENABLED: "false" }, DEFAULTS)).toBeNull();
    expect(loadUiConfig({ GST_UI_ENABLED: "1" }, DEFAULTS)).toBeNull();
  });

  it("parses a complete environment into a typed config", () => {
    const cfg = loadUiConfig(fullEnv(), DEFAULTS);
    expect(cfg).not.toBeNull();
    expect(cfg!.oauth.clientId).toBe("client-id-123");
    expect(cfg!.oauth.clientSecret).toBe("client-secret-456");
    expect(cfg!.oauth.redirectUri).toBe("https://gst.example.com/auth/callback");
    expect(cfg!.publicUrl).toBe("https://gst.example.com");
    expect(cfg!.sessionSecret).toHaveLength(32);
  });

  it("defaults the allowlist to the watched account when GST_UI_ALLOWED_EMAILS is unset", () => {
    const cfg = loadUiConfig(fullEnv(), DEFAULTS);
    expect(cfg!.allowedEmails).toEqual(["owner@example.com"]);
  });

  it("parses GST_UI_ALLOWED_EMAILS as a trimmed, lowercased CSV", () => {
    const cfg = loadUiConfig(
      { ...fullEnv(), GST_UI_ALLOWED_EMAILS: " Alice@Example.com , bob@example.com " },
      DEFAULTS,
    );
    expect(cfg!.allowedEmails).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("throws a clear error naming every missing required var when enabled", () => {
    expect(() => loadUiConfig({ GST_UI_ENABLED: "true" }, DEFAULTS)).toThrow(
      /GST_UI_OAUTH_CLIENT_ID.*GST_UI_OAUTH_CLIENT_SECRET.*GST_UI_SESSION_SECRET.*GST_UI_PUBLIC_URL/s,
    );
  });

  it("rejects a session secret shorter than 32 chars", () => {
    expect(() =>
      loadUiConfig({ ...fullEnv(), GST_UI_SESSION_SECRET: "tooshort" }, DEFAULTS),
    ).toThrow(/GST_UI_SESSION_SECRET/);
  });

  it("rejects a non-URL public URL", () => {
    expect(() =>
      loadUiConfig({ ...fullEnv(), GST_UI_PUBLIC_URL: "not-a-url" }, DEFAULTS),
    ).toThrow(/GST_UI_PUBLIC_URL/);
  });
});
