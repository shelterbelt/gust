import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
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

describe("Dashboard dryRun toggle", () => {
  /** Serve health with the given dryRun and capture any PUT body. */
  function mockHealthAndSettings(dryRun: boolean, captured: { body?: unknown }) {
    mockFetch(async (url, init) => {
      if (url === "/api/settings/dry-run") {
        captured.body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ dryRun: !dryRun }), { status: 200 });
      }
      return new Response(JSON.stringify({ ...HEALTH, dryRun }), { status: 200 });
    });
  }

  it("switches to Live after confirmation (PUT dryRun:false)", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const captured: { body?: unknown } = {};
    mockHealthAndSettings(true, captured);
    renderDashboard(<Dashboard />);

    await userEvent.click(await screen.findByRole("button", { name: /switch to live/i }));
    await waitFor(() => expect(captured.body).toEqual({ dryRun: false }));
  });

  it("does not switch to Live when the confirmation is cancelled", async () => {
    vi.stubGlobal("confirm", vi.fn(() => false));
    const captured: { body?: unknown } = {};
    mockHealthAndSettings(true, captured);
    renderDashboard(<Dashboard />);

    await userEvent.click(await screen.findByRole("button", { name: /switch to live/i }));
    expect(captured.body).toBeUndefined();
  });

  it("switches to dry run without confirmation (PUT dryRun:true)", async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmSpy);
    const captured: { body?: unknown } = {};
    mockHealthAndSettings(false, captured);
    renderDashboard(<Dashboard />);

    await userEvent.click(await screen.findByRole("button", { name: /switch to dry run/i }));
    await waitFor(() => expect(captured.body).toEqual({ dryRun: true }));
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
