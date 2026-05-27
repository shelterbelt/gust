import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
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

afterEach(() => vi.unstubAllGlobals());

describe("Training", () => {
  it("renders the eval metrics", async () => {
    mockFetch(async (url) => {
      if (url === "/api/training/eval") return new Response(JSON.stringify({ eval: EVAL }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    renderPage(<Training />);

    expect(await screen.findByText(/0\.81/)).toBeInTheDocument(); // micro-F1
    expect(screen.getByText(/0\.66/)).toBeInTheDocument(); // macro-F1
  });

  it("shows a placeholder when no eval metrics are published", async () => {
    mockFetch(async () => new Response(JSON.stringify({ eval: null }), { status: 200 }));
    renderPage(<Training />);

    expect(await screen.findByText(/no eval metrics published yet/i)).toBeInTheDocument();
  });

  it("has no retrain trigger (training control lives in the trainer service)", async () => {
    mockFetch(async () => new Response(JSON.stringify({ eval: null }), { status: 200 }));
    renderPage(<Training />);

    await screen.findByText(/no eval metrics published yet/i);
    expect(screen.queryByRole("button", { name: /retrain/i })).not.toBeInTheDocument();
  });
});
