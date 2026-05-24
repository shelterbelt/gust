import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Training } from "./Training.js";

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

const RUNS = [
  {
    name: "gst-trainer-manual-1",
    active: false,
    succeeded: true,
    failed: false,
    startTime: "2026-05-23T00:00:00Z",
    completionTime: "2026-05-23T00:20:00Z",
  },
];
const EVAL = { model_version: 7, micro_f1: 0.81, macro_f1: 0.66 };

afterEach(() => vi.unstubAllGlobals());

describe("Training", () => {
  it("renders recent runs and eval metrics", async () => {
    mockFetch(async (url) => {
      if (url === "/api/training/status") return new Response(JSON.stringify({ runs: RUNS }), { status: 200 });
      if (url === "/api/training/eval") return new Response(JSON.stringify({ eval: EVAL }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    renderPage(<Training />);

    expect(await screen.findByText("gst-trainer-manual-1")).toBeInTheDocument();
    expect(screen.getByText("succeeded")).toBeInTheDocument();
    expect(screen.getByText(/0\.81/)).toBeInTheDocument(); // micro-F1
  });

  it("triggers a retrain after confirmation", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const calls: string[] = [];
    mockFetch(async (url) => {
      calls.push(url);
      if (url === "/api/training/run") return new Response(JSON.stringify({ name: "x" }), { status: 200 });
      if (url === "/api/training/status") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
      return new Response(JSON.stringify({ eval: null }), { status: 200 });
    });
    renderPage(<Training />);

    await userEvent.click(await screen.findByRole("button", { name: /retrain now/i }));
    await waitFor(() => expect(calls).toContain("/api/training/run"));
  });

  it("shows an 'already running' message on 409", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    mockFetch(async (url) => {
      if (url === "/api/training/run") return new Response("conflict", { status: 409 });
      if (url === "/api/training/status") return new Response(JSON.stringify({ runs: [] }), { status: 200 });
      return new Response(JSON.stringify({ eval: null }), { status: 200 });
    });
    renderPage(<Training />);

    await userEvent.click(await screen.findByRole("button", { name: /retrain now/i }));
    expect(await screen.findByText(/already active/i)).toBeInTheDocument();
  });

  it("shows a not-enabled message when training routes are absent (404)", async () => {
    mockFetch(async (url) => {
      if (url === "/api/training/status") return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ eval: null }), { status: 200 });
    });
    renderPage(<Training />);
    expect(await screen.findByText(/not enabled/i)).toBeInTheDocument();
  });

  it("still shows eval metrics when the training trigger is disabled (control 404, eval 200)", async () => {
    mockFetch(async (url) => {
      if (url === "/api/training/status") return new Response("not found", { status: 404 });
      if (url === "/api/training/eval") return new Response(JSON.stringify({ eval: EVAL }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    renderPage(<Training />);

    // The trigger is gated off…
    expect(await screen.findByText(/not enabled/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retrain now/i })).not.toBeInTheDocument();
    // …but the S3-sourced eval metrics still render.
    expect(await screen.findByText(/0\.81/)).toBeInTheDocument();
  });
});
