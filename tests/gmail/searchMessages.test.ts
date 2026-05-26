import { describe, expect, it } from "vitest";

import { GmailClient, type GmailService } from "../../src/gmail/client.js";

/** Minimal fake exposing only users.messages.list, capturing the call. */
function fakeService(messages: { id: string; threadId: string }[]) {
  const calls: { userId: string; q?: string; maxResults?: number }[] = [];
  const service = {
    users: {
      messages: {
        list: async (params: { userId: string; q?: string; maxResults?: number }) => {
          calls.push(params);
          return { data: { messages } };
        },
      },
    },
  } as unknown as GmailService;
  return { service, calls };
}

describe("GmailClient.searchMessages", () => {
  it("passes the query + maxResults and maps refs", async () => {
    const { service, calls } = fakeService([
      { id: "a", threadId: "t1" },
      { id: "b", threadId: "t2" },
    ]);
    const client = new GmailClient(service);

    const refs = await client.searchMessages("from:acme newer_than:7d", 10);

    expect(refs).toEqual([
      { id: "a", threadId: "t1" },
      { id: "b", threadId: "t2" },
    ]);
    expect(calls[0]).toEqual({ userId: "me", q: "from:acme newer_than:7d", maxResults: 10 });
  });

  it("returns an empty array when Gmail reports no messages", async () => {
    const { service } = fakeService([]);
    const client = new GmailClient(service);
    // No `messages` key at all → empty.
    (service.users.messages as unknown as { list: () => Promise<{ data: object }> }).list =
      async () => ({ data: {} });
    expect(await client.searchMessages("nope", 5)).toEqual([]);
  });
});
