import { describe, expect, it, vi } from "vitest";

import type { GmailClient } from "../../src/gmail/client.js";
import { formatExpiration, registerWatch } from "../../src/cli/watch.js";

function makeGmail(): { client: GmailClient; watch: ReturnType<typeof vi.fn> } {
  const watch = vi.fn(async (_topic: string, _labelIds?: readonly string[]) => ({
    historyId: "12345",
    expiration: "1735689600000",
  }));
  return {
    client: { watch } as unknown as GmailClient,
    watch,
  };
}

describe("registerWatch", () => {
  it("forwards the topic to gmail.watch and returns the historyId + expiration", async () => {
    const { client, watch } = makeGmail();
    const result = await registerWatch({
      gmail: client,
      topicName: "projects/my-project/topics/gmail-watch",
    });
    expect(watch).toHaveBeenCalledWith("projects/my-project/topics/gmail-watch");
    expect(result.historyId).toBe("12345");
    expect(result.expiration).toBe("1735689600000");
  });

  it("is idempotent across repeated calls (Gmail's watch returns a refreshed expiration)", async () => {
    const { client, watch } = makeGmail();
    await registerWatch({ gmail: client, topicName: "projects/p/topics/t" });
    await registerWatch({ gmail: client, topicName: "projects/p/topics/t" });
    expect(watch).toHaveBeenCalledTimes(2);
  });
});

describe("formatExpiration", () => {
  it("renders ms-since-epoch (numeric or string) as ISO 8601 UTC", () => {
    expect(formatExpiration("1735689600000")).toBe("2025-01-01T00:00:00.000Z");
    expect(formatExpiration(1735689600000)).toBe("2025-01-01T00:00:00.000Z");
  });

  it("returns '<unknown>' for unparseable values", () => {
    expect(formatExpiration("not-a-number")).toBe("<unknown>");
    expect(formatExpiration("0")).toBe("<unknown>");
  });
});
