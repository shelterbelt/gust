/**
 * Parse + validate the operations-UI environment into a typed config.
 *
 * The UI is opt-in: with `GST_UI_ENABLED` unset (or not "true"), this returns
 * `null` and the worker mounts nothing. When enabled, all OAuth/session vars
 * are required — an incomplete config throws at boot with a precise message
 * naming every missing/invalid var, rather than half-starting a UI that can't
 * authenticate.
 *
 * The session secret signs the auth cookie, so it must be long enough to be a
 * real secret (≥ 32 chars). The public URL is the externally reachable origin
 * (public ingress), used to derive the OAuth redirect URI that must match the
 * one registered in the Google console.
 */

export interface UiConfig {
  readonly oauth: {
    readonly clientId: string;
    readonly clientSecret: string;
    /** Derived: `${publicUrl}/auth/callback`. Register this in the Google console. */
    readonly redirectUri: string;
  };
  readonly sessionSecret: string;
  readonly publicUrl: string;
  /** Lowercased; only these Google accounts may sign in. */
  readonly allowedEmails: readonly string[];
}

export interface UiConfigDefaults {
  /** Allowlist when GST_UI_ALLOWED_EMAILS is unset — typically [cfg.gmail.account]. */
  readonly defaultAllowedEmails: readonly string[];
}

const MIN_SESSION_SECRET_LENGTH = 32;

function isValidUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function parseEmails(csv: string | undefined, fallback: readonly string[]): string[] {
  if (csv === undefined || csv.trim() === "") return fallback.map((e) => e.toLowerCase());
  return csv
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
}

export function loadUiConfig(
  env: NodeJS.ProcessEnv,
  defaults: UiConfigDefaults,
): UiConfig | null {
  if (env.GST_UI_ENABLED !== "true") return null;

  const clientId = env.GST_UI_OAUTH_CLIENT_ID ?? "";
  const clientSecret = env.GST_UI_OAUTH_CLIENT_SECRET ?? "";
  const sessionSecret = env.GST_UI_SESSION_SECRET ?? "";
  const publicUrlRaw = (env.GST_UI_PUBLIC_URL ?? "").replace(/\/+$/, "");

  // Collected in a fixed order so the error reads predictably.
  const errors: string[] = [];
  if (clientId === "") errors.push("GST_UI_OAUTH_CLIENT_ID is required");
  if (clientSecret === "") errors.push("GST_UI_OAUTH_CLIENT_SECRET is required");
  if (sessionSecret === "") errors.push("GST_UI_SESSION_SECRET is required");
  else if (sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    errors.push(`GST_UI_SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters`);
  }
  if (publicUrlRaw === "") errors.push("GST_UI_PUBLIC_URL is required");
  else if (!isValidUrl(publicUrlRaw)) errors.push("GST_UI_PUBLIC_URL must be a valid URL");

  if (errors.length > 0) {
    throw new Error(
      `GST_UI_ENABLED=true but the UI config is invalid:\n${errors
        .map((e) => `  - ${e}`)
        .join("\n")}`,
    );
  }

  return {
    oauth: {
      clientId,
      clientSecret,
      redirectUri: `${publicUrlRaw}/auth/callback`,
    },
    sessionSecret,
    publicUrl: publicUrlRaw,
    allowedEmails: parseEmails(env.GST_UI_ALLOWED_EMAILS, defaults.defaultAllowedEmails),
  };
}
