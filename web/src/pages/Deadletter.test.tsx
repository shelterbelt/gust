import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DeadletterEntry } from "../api/client.js";
import { Deadletter } from "./Deadletter.js";

const POLL: DeadletterEntry = {
  id: "id-poll",
  at: "2026-05-22T00:00:00.000Z",
  source: "poll",
  kind: "permanent",
  gmailMessageId: "gmail-1",
  error: "boom",
  retryable: true,
};
const INVALID: DeadletterEntry = {
  id: "id-invalid",
  at: "2026-05-22T00:02:00.000Z",
  source: "pubsub",
  kind: "invalid_payload",
  error: "bad json",
  retryable: false,
};

function renderPage(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => handler(url, init)),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("Deadletter", () => {
  it("shows the empty state when the queue is empty", async () => {
    mockFetch(async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }));
    renderPage(<Deadletter />);
    expect(await screen.findByText(/queue is empty/i)).toBeInTheDocument();
  });

  it("lists entries and disables Retry for non-retryable ones", async () => {
    mockFetch(async () => new Response(JSON.stringify({ entries: [POLL, INVALID] }), { status: 200 }));
    renderPage(<Deadletter />);

    expect(await screen.findByText("gmail-1")).toBeInTheDocument();
    expect(screen.getByText("bad json")).toBeInTheDocument();

    const retryButtons = screen.getAllByRole("button", { name: /^retry$/i });
    expect(retryButtons[0]).toBeEnabled(); // poll entry
    expect(retryButtons[1]).toBeDisabled(); // invalid_payload
  });

  it("calls the retry endpoint when Retry is clicked", async () => {
    const calls: string[] = [];
    mockFetch(async (url) => {
      calls.push(url);
      if (url === "/api/deadletter/retry") {
        return new Response(JSON.stringify({ outcomes: [{ id: "id-poll", status: "retried" }], removed: 1 }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ entries: [POLL] }), { status: 200 });
    });
    renderPage(<Deadletter />);

    await userEvent.click(await screen.findByRole("button", { name: /^retry$/i }));
    await waitFor(() => expect(calls).toContain("/api/deadletter/retry"));
  });

  it("calls the discard endpoint when Discard is clicked", async () => {
    const calls: string[] = [];
    mockFetch(async (url) => {
      calls.push(url);
      if (url === "/api/deadletter/discard") {
        return new Response(JSON.stringify({ removed: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ entries: [POLL] }), { status: 200 });
    });
    renderPage(<Deadletter />);

    await userEvent.click(await screen.findByRole("button", { name: /^discard$/i }));
    await waitFor(() => expect(calls).toContain("/api/deadletter/discard"));
  });
});
