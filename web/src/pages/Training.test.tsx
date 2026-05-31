import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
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

const EVAL = { model_version: 7, micro_f1: 0.81, macro_f1: 0.66 };
const RUN = {
  id: "20260530t000000-0001-train",
  operation: "train",
  version: "20260530",
  status: "succeeded",
  started_at: "2026-05-30T00:00:00Z",
  finished_at: "2026-05-30T00:05:00Z",
};

/** Route the three training endpoints to canned responses. */
function mockTraining(opts: {
  eval?: unknown;
  runs?: unknown[];
  log?: string | null;
}) {
  mockFetch(async (url) => {
    if (url === "/api/training/eval")
      return new Response(JSON.stringify({ eval: opts.eval ?? null }), { status: 200 });
    if (url === "/api/training/runs")
      return new Response(JSON.stringify({ runs: opts.runs ?? [] }), { status: 200 });
    if (url.includes("/log")) {
      if (opts.log == null) return new Response(JSON.stringify({}), { status: 404 });
      return new Response(JSON.stringify({ log: opts.log }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Training", () => {
  it("renders the eval metrics", async () => {
    mockTraining({ eval: EVAL, runs: [] });
    renderPage(<Training />);

    expect(await screen.findByText(/0\.81/)).toBeInTheDocument(); // micro-F1
    expect(screen.getByText(/0\.66/)).toBeInTheDocument(); // macro-F1
  });

  it("shows a placeholder when no eval metrics are published", async () => {
    mockTraining({ eval: null, runs: [] });
    renderPage(<Training />);

    expect(await screen.findByText(/no eval metrics published yet/i)).toBeInTheDocument();
  });

  it("has no retrain trigger (training control lives in the trainer service)", async () => {
    mockTraining({ eval: null, runs: [] });
    renderPage(<Training />);

    await screen.findByText(/no eval metrics published yet/i);
    expect(screen.queryByRole("button", { name: /retrain/i })).not.toBeInTheDocument();
  });

  it("lists recent runs with their status", async () => {
    mockTraining({ runs: [RUN] });
    renderPage(<Training />);

    expect(await screen.findByText(/train · 20260530/)).toBeInTheDocument();
    expect(screen.getByText("succeeded")).toBeInTheDocument();
  });

  it("shows a placeholder when no runs are recorded", async () => {
    mockTraining({ runs: [] });
    renderPage(<Training />);

    expect(await screen.findByText(/no training runs recorded yet/i)).toBeInTheDocument();
  });

  it("loads a run's log when its row is clicked", async () => {
    mockTraining({ runs: [RUN], log: "pull-data ok\nfit ok" });
    renderPage(<Training />);

    await screen.findByText(/train · 20260530/);
    await userEvent.click(screen.getByRole("button", { name: /train · 20260530/ }));

    expect(await screen.findByText(/pull-data ok/)).toBeInTheDocument();
  });
});
