import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HealthResponse } from "../api/client.js";
import { Operations } from "./Operations.js";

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

/** A minimal health payload pinned to the given notification mode. */
function health(kind: HealthResponse["notificationKind"]): Response {
  return new Response(JSON.stringify({ notificationKind: kind }), { status: 200 });
}

afterEach(() => vi.unstubAllGlobals());

describe("Operations — reclassify", () => {
  it("posts the entered message ids and renders per-id results", async () => {
    let postedBody: unknown;
    mockFetch(async (url, init) => {
      if (url === "/api/reclassify") {
        postedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            results: [{ messageId: "m1", status: "ok", proposed: ["L_x"], applied: ["L_x"] }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
    renderPage(<Operations />);

    await userEvent.type(screen.getByLabelText(/message ids/i), "m1");
    await userEvent.click(screen.getByRole("button", { name: /reclassify/i }));

    expect(await screen.findByRole("cell", { name: "ok" })).toBeInTheDocument(); // status cell
    expect(screen.getAllByText("L_x")).toHaveLength(2); // proposed + applied cells
    await waitFor(() => expect(postedBody).toEqual({ messageIds: ["m1"] }));
  });
});

describe("Operations — watch", () => {
  it("registers the watch and shows the new expiry (pubsub mode)", async () => {
    mockFetch(async (url) => {
      if (url === "/api/health") return health("pubsub");
      if (url === "/api/watch") {
        return new Response(JSON.stringify({ historyId: "777", expiration: "1700000000000" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });
    renderPage(<Operations />);

    await userEvent.click(await screen.findByRole("button", { name: /register watch/i }));
    expect(await screen.findByText(/777/)).toBeInTheDocument();
  });

  it("hides the watch card in poll mode", async () => {
    mockFetch(async (url) => {
      if (url === "/api/health") return health("poll");
      return new Response("{}", { status: 200 });
    });
    renderPage(<Operations />);

    // Reclassify is mode-agnostic and always renders; the watch card must not.
    expect(await screen.findByRole("button", { name: /reclassify/i })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /register watch/i })).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/gmail watch/i)).not.toBeInTheDocument();
  });

  it("surfaces a watch failure (pubsub mode)", async () => {
    mockFetch(async (url) => {
      if (url === "/api/health") return health("pubsub");
      if (url === "/api/watch") return new Response("boom", { status: 500 });
      return new Response("{}", { status: 200 });
    });
    renderPage(<Operations />);

    await userEvent.click(await screen.findByRole("button", { name: /register watch/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/failed|500/i);
  });
});
