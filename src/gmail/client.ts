import { readFile } from "node:fs/promises";

import { OAuth2Client } from "google-auth-library";
import { google } from "googleapis";

import type {
  GmailLabel,
  GmailMessage,
  GmailProfile,
  HistoryListResponse,
  MessageFormat,
  MessageRef,
  WatchResponse,
} from "./types.js";

/**
 * Narrow structural interface for the subset of the googleapis Gmail
 * surface this client uses. Lets tests pass a fake without depending on
 * the googleapis types.
 */
export interface GmailService {
  users: {
    labels: {
      list: (params: { userId: string }) => Promise<{ data: { labels?: GmailLabel[] } }>;
    };
    messages: {
      get: (params: {
        userId: string;
        id: string;
        format: MessageFormat;
      }) => Promise<{ data: GmailMessage }>;
      list: (params: {
        userId: string;
        q?: string;
        maxResults?: number;
      }) => Promise<{ data: { messages?: MessageRef[]; nextPageToken?: string } }>;
      modify: (params: {
        userId: string;
        id: string;
        requestBody: { addLabelIds?: string[]; removeLabelIds?: string[] };
      }) => Promise<{ data: unknown }>;
    };
    history: {
      list: (params: {
        userId: string;
        startHistoryId: string;
        historyTypes?: string[];
        pageToken?: string;
      }) => Promise<{ data: HistoryListResponse }>;
    };
    getProfile: (params: { userId: string }) => Promise<{ data: GmailProfile }>;
    watch: (params: {
      userId: string;
      requestBody: { topicName: string; labelIds?: string[] };
    }) => Promise<{ data: WatchResponse }>;
    stop: (params: { userId: string }) => Promise<{ data: unknown }>;
  };
}

interface AuthorizedUserToken {
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  token_uri?: string;
  scopes?: string[];
}

/**
 * Env var holding the authorized-user token JSON inline — the same shape
 * `python -m training.auth` writes to disk. When set, it takes precedence
 * over the file at `paths.secrets`, letting a containerized deploy supply
 * credentials with no token file (and no read-write secrets mount).
 */
export const GMAIL_TOKEN_ENV_VAR = "GST_GMAIL_TOKEN";

/**
 * Parse an authorized-user token JSON string and build an OAuth2Client.
 * `source` is woven into error messages so the caller knows whether a bad
 * token came from the env var or a file.
 */
function buildClientFromToken(raw: string, source: string): OAuth2Client {
  let token: AuthorizedUserToken;
  try {
    token = JSON.parse(raw);
  } catch (err) {
    throw new Error(`OAuth token from ${source} is not valid JSON: ${(err as Error).message}`);
  }

  for (const field of ["client_id", "client_secret", "refresh_token"] as const) {
    if (!token[field]) {
      throw new Error(`OAuth token from ${source} is missing required field: ${field}.`);
    }
  }

  const client = new OAuth2Client(token.client_id, token.client_secret);
  client.setCredentials({ refresh_token: token.refresh_token });
  return client;
}

/**
 * Load OAuth credentials, preferring the GST_GMAIL_TOKEN env var over the
 * token file written by `python -m training.auth`. Read-only on the TS side
 * either way: token refresh happens in memory inside the OAuth2Client and is
 * never persisted. `tokenPath` is optional — omit it for an env-only deploy.
 */
export async function loadCredentials(tokenPath?: string): Promise<OAuth2Client> {
  const fromEnv = process.env[GMAIL_TOKEN_ENV_VAR];
  if (fromEnv && fromEnv.trim() !== "") {
    return buildClientFromToken(fromEnv, `${GMAIL_TOKEN_ENV_VAR} environment variable`);
  }

  if (!tokenPath) {
    throw new Error(
      `No OAuth credentials available: set ${GMAIL_TOKEN_ENV_VAR} or configure ` +
        "paths.secrets to a token file written by `python -m training.auth`.",
    );
  }

  let raw: string;
  try {
    raw = await readFile(tokenPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `OAuth token file not found at ${tokenPath}. ` +
          `Run \`python -m training.auth\` to create it, or set ${GMAIL_TOKEN_ENV_VAR}.`,
      );
    }
    throw err;
  }

  return buildClientFromToken(raw, `file ${tokenPath}`);
}

export function buildService(auth: OAuth2Client): GmailService {
  return google.gmail({ version: "v1", auth }) as unknown as GmailService;
}

export class GmailClient {
  constructor(private readonly service: GmailService) {}

  async listLabels(): Promise<readonly GmailLabel[]> {
    const resp = await this.service.users.labels.list({ userId: "me" });
    return resp.data.labels ?? [];
  }

  async getMessage(id: string, format: MessageFormat = "full"): Promise<GmailMessage> {
    const resp = await this.service.users.messages.get({ userId: "me", id, format });
    return resp.data;
  }

  /**
   * Search messages with a Gmail query string (the same `q` as the Gmail search
   * box). Returns id/threadId refs only — callers fetch metadata as needed.
   */
  async searchMessages(query: string, maxResults: number): Promise<MessageRef[]> {
    const resp = await this.service.users.messages.list({ userId: "me", q: query, maxResults });
    return (resp.data.messages ?? []).map((m) => ({ id: m.id, threadId: m.threadId }));
  }

  /**
   * Add labels to a message. The wrapper deliberately does NOT expose
   * removeLabelIds — the SPEC boundary forbids the runtime from ever
   * removing a label, so the only safe way to enforce that is to make it
   * structurally impossible to call.
   */
  async addLabels(id: string, labelIds: readonly string[]): Promise<void> {
    if (labelIds.length === 0) return;
    await this.service.users.messages.modify({
      userId: "me",
      id,
      requestBody: { addLabelIds: [...labelIds] },
    });
  }

  async watch(topicName: string, labelIds?: readonly string[]): Promise<WatchResponse> {
    const requestBody: { topicName: string; labelIds?: string[] } = { topicName };
    if (labelIds && labelIds.length > 0) {
      requestBody.labelIds = [...labelIds];
    }
    const resp = await this.service.users.watch({ userId: "me", requestBody });
    return resp.data;
  }

  async stopWatch(): Promise<void> {
    await this.service.users.stop({ userId: "me" });
  }

  /**
   * Return Gmail's current profile snapshot — used by the polling worker
   * to seed an initial historyId cursor when no prior state exists.
   */
  async getProfile(): Promise<GmailProfile> {
    const resp = await this.service.users.getProfile({ userId: "me" });
    return resp.data;
  }

  /**
   * Page through users.history.list returning both the new message refs
   * and the latest historyId Gmail reported in the response. The Pub/Sub
   * worker doesn't need the cursor (it uses the notification's historyId)
   * — but the polling worker does, so this method exists alongside
   * listAddedMessagesSince.
   */
  async listHistorySince(startHistoryId: string): Promise<{
    messages: MessageRef[];
    latestHistoryId: string;
  }> {
    const seen = new Set<string>();
    const messages: MessageRef[] = [];
    let pageToken: string | undefined;
    let latestHistoryId = startHistoryId;
    do {
      const resp = await this.service.users.history.list({
        userId: "me",
        startHistoryId,
        historyTypes: ["messageAdded"],
        ...(pageToken ? { pageToken } : {}),
      });
      if (resp.data.historyId) latestHistoryId = resp.data.historyId;
      for (const record of resp.data.history ?? []) {
        for (const entry of record.messagesAdded ?? []) {
          if (!seen.has(entry.message.id)) {
            seen.add(entry.message.id);
            messages.push(entry.message);
          }
        }
      }
      pageToken = resp.data.nextPageToken;
    } while (pageToken);
    return { messages, latestHistoryId };
  }

  /**
   * Page through users.history.list, returning every messageAdded
   * ref since startHistoryId. Deduplicates message ids that appear
   * in more than one history record.
   */
  async listAddedMessagesSince(startHistoryId: string): Promise<MessageRef[]> {
    const seen = new Set<string>();
    const out: MessageRef[] = [];
    let pageToken: string | undefined;
    do {
      const resp = await this.service.users.history.list({
        userId: "me",
        startHistoryId,
        historyTypes: ["messageAdded"],
        ...(pageToken ? { pageToken } : {}),
      });
      for (const record of resp.data.history ?? []) {
        for (const entry of record.messagesAdded ?? []) {
          if (!seen.has(entry.message.id)) {
            seen.add(entry.message.id);
            out.push(entry.message);
          }
        }
      }
      pageToken = resp.data.nextPageToken;
    } while (pageToken);
    return out;
  }
}
