import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AssessmentPage, AssessmentSummary } from "../api/client.js";
import { ReviewedMail } from "./ReviewedMail.js";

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

  it("renders distinct proposed and applied chips", async () => {
    mockFetch(async () =>
      ok({ entries: [entry({ proposed: ["Label_A"], applied: ["Label_A"] })], nextCursor: null }),
    );
    renderPage(<ReviewedMail />);

    const row = (await screen.findByText("Quarterly numbers")).closest("tr")!;
    expect(within(row).getAllByText("Label_A")).toHaveLength(2); // proposed + applied cells
  });
});
