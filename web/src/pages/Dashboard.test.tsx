import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HealthResponse } from "../api/client.js";
import { Dashboard } from "./Dashboard.js";

const HEALTH: HealthResponse = {
  ok: true,
  modelVersion: 7,
  lastHistoryId: "12345",
  lastProcessedAt: "2026-05-22T00:00:00.000Z",
  notificationKind: "pubsub",
  dryRun: true,
  recentActivity: [
    {
      messageId: "m1",
      modelVersion: 7,
      proposed: ["Label_Work"],
      applied: [],
      dryRun: true,
      at: "2026-05-22T00:01:00.000Z",
    },
  ],
};

function renderDashboard(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function mockFetch(impl: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(impl));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Dashboard", () => {
  it("shows a loading state while the request is pending", () => {
    mockFetch(() => new Promise<Response>(() => {})); // never resolves
    renderDashboard(<Dashboard />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it("renders health data once loaded", async () => {
    mockFetch(async () => new Response(JSON.stringify(HEALTH), { status: 200 }));
    renderDashboard(<Dashboard />);

    expect(await screen.findByText("7")).toBeInTheDocument(); // model version
    expect(screen.getByText(/pubsub/i)).toBeInTheDocument();
    expect(screen.getByText("Dry run")).toBeInTheDocument(); // Mode card (exact, not "(dry run)")
    expect(screen.getByText("m1")).toBeInTheDocument(); // activity row
    expect(screen.getByText("Label_Work")).toBeInTheDocument();
  });

  it("shows an error state when the request fails", async () => {
    mockFetch(async () => new Response("boom", { status: 500 }));
    renderDashboard(<Dashboard />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/failed/i);
  });

  it("invokes onUnauthorized on a 401 instead of rendering data", async () => {
    mockFetch(async () => new Response("no", { status: 401 }));
    const onUnauthorized = vi.fn();
    renderDashboard(<Dashboard onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });
});
