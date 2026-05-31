import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GmailClient, loadCredentials, type GmailService } from "../../src/gmail/client.js";

// ---- Fake service helpers -----------------------------------------------

interface CapturedCall<T = unknown> {
  args: T;
}

function makeService(): {
  service: GmailService;
  calls: {
    labelsList: CapturedCall<{ userId: string }>[];
    messagesGet: CapturedCall<{ userId: string; id: string; format: string }>[];
    messagesModify: CapturedCall<{
      userId: string;
      id: string;
      requestBody: { addLabelIds?: string[]; removeLabelIds?: string[] };
    }>[];
    watch: CapturedCall<{
      userId: string;
      requestBody: { topicName: string; labelIds?: string[] };
    }>[];
    stop: CapturedCall<{ userId: string }>[];
  };
  responses: {
    labelsList: { data: { labels?: { id: string; name: string; type: string }[] } };
    messagesGet: { data: { id: string; threadId: string; labelIds?: string[] } };
    messagesModify: { data: { id: string } };
    watch: { data: { historyId: string; expiration: string } };
    stop: { data: object };
  };
} {
  const calls = {
    labelsList: [] as CapturedCall<{ userId: string }>[],
    messagesGet: [] as CapturedCall<{ userId: string; id: string; format: string }>[],
    messagesModify: [] as CapturedCall<{
      userId: string;
      id: string;
      requestBody: { addLabelIds?: string[]; removeLabelIds?: string[] };
    }>[],
    watch: [] as CapturedCall<{
      userId: string;
      requestBody: { topicName: string; labelIds?: string[] };
    }>[],
    stop: [] as CapturedCall<{ userId: string }>[],
  };
  const responses = {
    labelsList: { data: { labels: [] as { id: string; name: string; type: string }[] } },
    messagesGet: { data: { id: "", threadId: "" } } as {
      data: { id: string; threadId: string; labelIds?: string[] };
    },
    messagesModify: { data: { id: "" } },
    watch: { data: { historyId: "0", expiration: "0" } },
    stop: { data: {} as object },
  };
  const service: GmailService = {
    users: {
      labels: {
        list: async (p) => {
          calls.labelsList.push({ args: p });
          return responses.labelsList;
        },
      },
      messages: {
        get: async (p) => {
          calls.messagesGet.push({ args: p });
          return responses.messagesGet;
        },
        // searchMessages is covered by tests/gmail/searchMessages.test.ts.
        list: async () => ({ data: {} }),
        modify: async (p) => {
          calls.messagesModify.push({ args: p });
          return responses.messagesModify;
        },
      },
      history: {
        // No T5 test exercises history — covered by tests/pubsub/.
        list: async () => ({ data: {} }),
      },
      getProfile: async () => ({
        data: { emailAddress: "you@example.com", historyId: "0" },
      }),
      watch: async (p) => {
        calls.watch.push({ args: p });
        return responses.watch;
      },
      stop: async (p) => {
        calls.stop.push({ args: p });
        return responses.stop;
      },
    },
  };
  return { service, calls, responses };
}

// ---- listLabels ---------------------------------------------------------

describe("GmailClient.listLabels", () => {
  it("returns labels from the response", async () => {
    const { service, responses } = makeService();
    responses.labelsList.data.labels = [
      { id: "Label_1", name: "Receipt", type: "user" },
      { id: "INBOX", name: "INBOX", type: "system" },
    ];
    const labels = await new GmailClient(service).listLabels();
    expect(labels).toHaveLength(2);
    expect(labels[0]!.id).toBe("Label_1");
  });

  it("returns empty array when response has no labels", async () => {
    const { service, responses } = makeService();
    responses.labelsList.data = {};
    const labels = await new GmailClient(service).listLabels();
    expect(labels).toEqual([]);
  });

  it("calls the endpoint with userId='me'", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).listLabels();
    expect(calls.labelsList).toHaveLength(1);
    expect(calls.labelsList[0]!.args).toEqual({ userId: "me" });
  });
});

// ---- getMessage ---------------------------------------------------------

describe("GmailClient.getMessage", () => {
  it("defaults to format='full'", async () => {
    const { service, calls, responses } = makeService();
    responses.messagesGet.data = { id: "abc", threadId: "t1", labelIds: ["INBOX"] };
    const msg = await new GmailClient(service).getMessage("abc");
    expect(msg.id).toBe("abc");
    expect(calls.messagesGet[0]!.args).toEqual({ userId: "me", id: "abc", format: "full" });
  });

  it("passes through alternate format values", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).getMessage("abc", "metadata");
    expect(calls.messagesGet[0]!.args.format).toBe("metadata");
  });
});

// ---- addLabels (boundary: cannot remove labels) -------------------------

describe("GmailClient.addLabels", () => {
  it("sends addLabelIds and never sends removeLabelIds", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).addLabels("abc", ["Label_1", "Label_2"]);
    expect(calls.messagesModify).toHaveLength(1);
    expect(calls.messagesModify[0]!.args.requestBody.addLabelIds).toEqual([
      "Label_1",
      "Label_2",
    ]);
    expect(calls.messagesModify[0]!.args.requestBody.removeLabelIds).toBeUndefined();
  });

  it("makes no API call when given an empty label list", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).addLabels("abc", []);
    expect(calls.messagesModify).toHaveLength(0);
  });

  // Type-level boundary: the GmailClient surface intentionally does NOT
  // expose a removeLabels or modifyLabels method. The line below would not
  // compile if such a method existed — leaving it as a comment-anchored
  // contract reminder rather than a runtime test.
  //
  //   client.removeLabels?.("abc", ["X"]);  // <-- must not type-check
});

// ---- watch / stopWatch --------------------------------------------------

describe("GmailClient.watch", () => {
  it("passes topicName through and returns historyId + expiration", async () => {
    const { service, calls, responses } = makeService();
    responses.watch.data = { historyId: "12345", expiration: "1735689600000" };
    const result = await new GmailClient(service).watch(
      "projects/my-project/topics/gmail-watch",
    );
    expect(result.historyId).toBe("12345");
    expect(result.expiration).toBe("1735689600000");
    expect(calls.watch[0]!.args.requestBody.topicName).toBe(
      "projects/my-project/topics/gmail-watch",
    );
    expect(calls.watch[0]!.args.requestBody.labelIds).toBeUndefined();
  });

  it("forwards optional labelIds filter when provided", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).watch("projects/p/topics/t", ["INBOX"]);
    expect(calls.watch[0]!.args.requestBody.labelIds).toEqual(["INBOX"]);
  });
});

describe("GmailClient.stopWatch", () => {
  it("calls users.stop with userId='me'", async () => {
    const { service, calls } = makeService();
    await new GmailClient(service).stopWatch();
    expect(calls.stop).toHaveLength(1);
    expect(calls.stop[0]!.args).toEqual({ userId: "me" });
  });
});

// ---- loadCredentials ----------------------------------------------------

describe("loadCredentials", () => {
  let tmpDir: string;
  let savedTokenEnv: string | undefined;

  const VALID_TOKEN = {
    client_id: "x",
    client_secret: "y",
    refresh_token: "z",
    token_uri: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/gmail.modify"],
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "gst-gmail-"));
    // Isolate file-based tests from a GST_GMAIL_TOKEN that may be set in the
    // developer's shell; env-based tests opt back in explicitly.
    savedTokenEnv = process.env.GST_GMAIL_TOKEN;
    delete process.env.GST_GMAIL_TOKEN;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    if (savedTokenEnv === undefined) delete process.env.GST_GMAIL_TOKEN;
    else process.env.GST_GMAIL_TOKEN = savedTokenEnv;
  });

  function writeToken(content: object | string): string {
    const p = join(tmpDir, "token.json");
    writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
    return p;
  }

  it("loads credentials from GST_GMAIL_TOKEN with no file present", async () => {
    process.env.GST_GMAIL_TOKEN = JSON.stringify(VALID_TOKEN);
    const client = await loadCredentials();
    expect(client.credentials.refresh_token).toBe("z");
  });

  it("prefers GST_GMAIL_TOKEN over the configured file path", async () => {
    const p = writeToken({ ...VALID_TOKEN, refresh_token: "from-file" });
    process.env.GST_GMAIL_TOKEN = JSON.stringify({ ...VALID_TOKEN, refresh_token: "from-env" });
    const client = await loadCredentials(p);
    expect(client.credentials.refresh_token).toBe("from-env");
  });

  it("errors clearly on invalid JSON in GST_GMAIL_TOKEN", async () => {
    process.env.GST_GMAIL_TOKEN = "{not valid json";
    await expect(loadCredentials()).rejects.toThrow(/not valid JSON/i);
  });

  it("errors clearly when GST_GMAIL_TOKEN is missing required fields", async () => {
    process.env.GST_GMAIL_TOKEN = JSON.stringify({ client_id: "x", client_secret: "y" });
    await expect(loadCredentials()).rejects.toThrow(/refresh_token/);
  });

  it("errors clearly when neither GST_GMAIL_TOKEN nor a path is available", async () => {
    await expect(loadCredentials()).rejects.toThrow(/GST_GMAIL_TOKEN/);
  });

  it("errors clearly when the token file is missing", async () => {
    await expect(loadCredentials(join(tmpDir, "missing.json"))).rejects.toThrow(
      /training\.auth/,
    );
  });

  it("errors clearly on invalid JSON", async () => {
    const p = writeToken("{not valid json");
    await expect(loadCredentials(p)).rejects.toThrow(/not valid JSON/i);
  });

  it("errors clearly when required fields are missing", async () => {
    const p = writeToken({ client_id: "x", client_secret: "y" }); // refresh_token missing
    await expect(loadCredentials(p)).rejects.toThrow(/refresh_token/);
  });

  it("returns an OAuth2 client without mutating the token file", async () => {
    const token = {
      client_id: "x",
      client_secret: "y",
      refresh_token: "z",
      token_uri: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/gmail.modify"],
    };
    const p = writeToken(token);
    const originalBytes = readFileSync(p);
    const originalMtime = statSync(p).mtimeMs;

    const client = await loadCredentials(p);
    expect(client.credentials.refresh_token).toBe("z");

    expect(readFileSync(p).equals(originalBytes)).toBe(true);
    expect(statSync(p).mtimeMs).toBe(originalMtime);
  });
});

