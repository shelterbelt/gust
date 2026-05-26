import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AssessmentDetail,
  AssessmentPage,
  AssessmentSummary,
  PickerResult,
} from "../api/client.js";
import { ReviewedMail } from "./ReviewedMail.js";

function picker(overrides: Partial<PickerResult> = {}): PickerResult {
  return {
    messageId: "g1",
    threadId: "tg1",
    subject: "Found mail",
    sender: "Someone <s@x.com>",
    date: "1716638400000",
    assessed: false,
    ...overrides,
  };
}

function detail(overrides: Partial<AssessmentDetail> = {}): AssessmentDetail {
  return {
    ...entry(),
    alreadyPresent: [],
    snippet: "the snippet",
    scores: [
      { labelId: "Label_1", labelName: "Work", score: 0.9, threshold: 0.5, applied: true },
      { labelId: "Label_2", labelName: "News", score: 0.2, threshold: 0.4, applied: false },
    ],
    ...overrides,
  };
}

const json = (obj: unknown) => new Response(JSON.stringify(obj), { status: 200 });
const isDetailUrl = (url: string) => /\/api\/assessments\/[^?]/.test(url);

function entry(overrides: Partial<AssessmentSummary> = {}): AssessmentSummary {
  return {
    id: 1,
    messageId: "m1",
    assessedAt: "2026-05-25T12:00:00.000Z",
    source: "poll",
    modelVersion: 7,
    dryRun: true,
    subject: "Quarterly numbers",
    sender: "boss@corp.com",
    senderName: "The Boss",
    proposed: ["Label_1"],
    applied: [],
    ...overrides,
  };
}

function renderPage(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function mockFetch(handler: (url: string) => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => handler(url)),
  );
}

const ok = (page: AssessmentPage) => new Response(JSON.stringify(page), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("ReviewedMail — history", () => {
  it("shows a loading state while pending", () => {
    mockFetch(() => new Promise<Response>(() => {}));
    renderPage(<ReviewedMail />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it("renders rows from /api/assessments", async () => {
    mockFetch(async () => ok({ entries: [entry()], nextCursor: null }));
    renderPage(<ReviewedMail />);

    expect(await screen.findByText("Quarterly numbers")).toBeInTheDocument();
    expect(screen.getByText("The Boss")).toBeInTheDocument();
    expect(screen.getByText("Label_1")).toBeInTheDocument();
    expect(screen.getByText("dry run")).toBeInTheDocument();
  });

  it("shows the empty state when there are no matches", async () => {
    mockFetch(async () => ok({ entries: [], nextCursor: null }));
    renderPage(<ReviewedMail />);
    expect(await screen.findByText(/no assessments match/i)).toBeInTheDocument();
  });

  it("shows an error state when the request fails", async () => {
    mockFetch(async () => new Response("boom", { status: 500 }));
    renderPage(<ReviewedMail />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/failed/i);
  });

  it("invokes onUnauthorized on a 401", async () => {
    mockFetch(async () => new Response("no", { status: 401 }));
    const onUnauthorized = vi.fn();
    renderPage(<ReviewedMail onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it("commits the search query to the request", async () => {
    const urls: string[] = [];
    mockFetch(async (url) => {
      urls.push(url);
      return ok({ entries: [entry()], nextCursor: null });
    });
    renderPage(<ReviewedMail />);
    await screen.findByText("Quarterly numbers");

    await userEvent.type(screen.getByLabelText(/search subject or sender/i), "acme");
    await userEvent.click(screen.getByRole("button", { name: /search/i }));

    await waitFor(() => expect(urls.some((u) => u.includes("q=acme"))).toBe(true));
  });

  it("shows human label names from /api/labels in the chips", async () => {
    mockFetch(async (url) => {
      if (url.includes("/api/labels")) {
        return json({ labels: [{ labelId: "Label_1", labelName: "Work" }] });
      }
      return ok({
        entries: [entry({ proposed: ["Label_1"], applied: ["Label_1"] })],
        nextCursor: null,
      });
    });
    renderPage(<ReviewedMail />);

    const row = (await screen.findByText("Quarterly numbers")).closest("tr")!;
    await waitFor(() => expect(within(row).getAllByText("Work")).toHaveLength(2)); // proposed + applied
    expect(within(row).queryByText("Label_1")).not.toBeInTheDocument(); // id replaced by name
  });

  it("filters by a model label chosen from the dropdown", async () => {
    const urls: string[] = [];
    mockFetch(async (url) => {
      urls.push(url);
      if (url.includes("/api/labels")) {
        return json({ labels: [{ labelId: "Label_1", labelName: "Work" }] });
      }
      return ok({ entries: [entry()], nextCursor: null });
    });
    renderPage(<ReviewedMail />);
    await screen.findByText("Quarterly numbers");

    await userEvent.selectOptions(screen.getByLabelText("Label"), await screen.findByRole("option", { name: "Work" }));
    await userEvent.click(screen.getByRole("button", { name: /^search$/i }));

    await waitFor(() => expect(urls.some((u) => u.includes("label=Label_1"))).toBe(true));
  });

  it("loads the next page via the cursor", async () => {
    mockFetch(async (url) => {
      if (url.includes("before=")) {
        return ok({ entries: [entry({ id: 2, subject: "Second page" })], nextCursor: null });
      }
      return ok({
        entries: [entry({ id: 1, subject: "First page" })],
        nextCursor: "2026-05-25T12:00:00.000Z|1",
      });
    });
    renderPage(<ReviewedMail />);

    await screen.findByText("First page");
    await userEvent.click(screen.getByRole("button", { name: /load more/i }));

    expect(await screen.findByText("Second page")).toBeInTheDocument();
    // Both pages remain rendered.
    expect(screen.getByText("First page")).toBeInTheDocument();
  });

  it("opens a detail drawer with per-label score bars on Details", async () => {
    mockFetch(async (url) => {
      if (isDetailUrl(url)) return json({ events: [detail()] });
      return ok({ entries: [entry()], nextCursor: null });
    });
    renderPage(<ReviewedMail />);
    await screen.findByText("Quarterly numbers");

    await userEvent.click(screen.getByRole("button", { name: /details/i }));

    const dialog = await screen.findByRole("dialog", { name: /assessment detail/i });
    expect(within(dialog).getByText("Work")).toBeInTheDocument();
    expect(within(dialog).getByText("News")).toBeInTheDocument();
    expect(within(dialog).getByText("0.90")).toBeInTheDocument();
    expect(within(dialog).getByTitle(/threshold 0.50/)).toBeInTheDocument();
  });

  it("resolves score label names from /api/labels in the drawer", async () => {
    mockFetch(async (url) => {
      if (url.includes("/api/labels")) {
        return json({ labels: [{ labelId: "Label_1", labelName: "Work" }] });
      }
      if (isDetailUrl(url)) {
        return json({
          events: [
            detail({
              // Stored name is the id (model exports ids as names) — must resolve to "Work".
              scores: [
                { labelId: "Label_1", labelName: "Label_1", score: 0.9, threshold: 0.5, applied: true },
              ],
            }),
          ],
        });
      }
      return ok({ entries: [entry()], nextCursor: null });
    });
    renderPage(<ReviewedMail />);
    await screen.findByText("Quarterly numbers");

    await userEvent.click(screen.getByRole("button", { name: /details/i }));
    const dialog = await screen.findByRole("dialog", { name: /assessment detail/i });
    await waitFor(() => expect(within(dialog).getByText("Work")).toBeInTheDocument());
    expect(within(dialog).queryByText("Label_1")).not.toBeInTheDocument();
  });

  it("re-assesses a message and refetches the detail", async () => {
    let detailCalls = 0;
    let reclassifyCalls = 0;
    mockFetch(async (url) => {
      if (url.includes("/api/reclassify")) {
        reclassifyCalls += 1;
        return json({ results: [{ messageId: "m1", status: "ok", proposed: [], applied: [] }] });
      }
      if (isDetailUrl(url)) {
        detailCalls += 1;
        return json({ events: [detail()] });
      }
      return ok({ entries: [entry()], nextCursor: null });
    });
    renderPage(<ReviewedMail />);
    await screen.findByText("Quarterly numbers");
    await userEvent.click(screen.getByRole("button", { name: /details/i }));
    await screen.findByRole("dialog", { name: /assessment detail/i });

    await userEvent.click(screen.getByRole("button", { name: /^re-assess$/i }));

    await waitFor(() => expect(reclassifyCalls).toBe(1));
    await waitFor(() => expect(detailCalls).toBeGreaterThanOrEqual(2)); // initial + refetch
  });

  it("renders distinct proposed and applied chips", async () => {
    mockFetch(async () =>
      ok({ entries: [entry({ proposed: ["Label_A"], applied: ["Label_A"] })], nextCursor: null }),
    );
    renderPage(<ReviewedMail />);

    const row = (await screen.findByText("Quarterly numbers")).closest("tr")!;
    expect(within(row).getAllByText("Label_A")).toHaveLength(2); // proposed + applied cells
  });
});

describe("ReviewedMail — find in Gmail", () => {
  it("searches Gmail and flags already-assessed results", async () => {
    mockFetch(async (url) => {
      if (url.includes("/api/messages/search")) {
        return json({
          results: [picker(), picker({ messageId: "g2", subject: "Already done", assessed: true })],
        });
      }
      return ok({ entries: [], nextCursor: null }); // history's initial load
    });
    renderPage(<ReviewedMail />);

    await userEvent.click(screen.getByRole("tab", { name: /find in gmail/i }));
    await userEvent.type(screen.getByLabelText(/gmail search query/i), "from:acme");
    await userEvent.click(screen.getByRole("button", { name: /^search$/i }));

    expect(await screen.findByText("Found mail")).toBeInTheDocument();
    expect(screen.getByText("Already done")).toBeInTheDocument();
    expect(screen.getByText("assessed ✓")).toBeInTheDocument();
  });

  it("assesses a picked message and opens the detail drawer", async () => {
    let reclassifyCalls = 0;
    mockFetch(async (url) => {
      if (url.includes("/api/messages/search")) return json({ results: [picker()] });
      if (url.includes("/api/reclassify")) {
        reclassifyCalls += 1;
        return json({ results: [{ messageId: "g1", status: "ok", proposed: [], applied: [] }] });
      }
      if (isDetailUrl(url)) return json({ events: [detail({ messageId: "g1" })] });
      return ok({ entries: [], nextCursor: null });
    });
    renderPage(<ReviewedMail />);

    await userEvent.click(screen.getByRole("tab", { name: /find in gmail/i }));
    await userEvent.type(screen.getByLabelText(/gmail search query/i), "from:acme");
    await userEvent.click(screen.getByRole("button", { name: /^search$/i }));
    await screen.findByText("Found mail");

    await userEvent.click(screen.getByRole("button", { name: /^assess$/i }));

    await waitFor(() => expect(reclassifyCalls).toBe(1));
    expect(await screen.findByRole("dialog", { name: /assessment detail/i })).toBeInTheDocument();
  });
});
