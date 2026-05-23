import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./App.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("renders the ops-console shell", () => {
    // App mounts the Dashboard, which fetches /api/health; keep it pending.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    render(<App />);
    expect(screen.getByRole("heading", { name: "gmail-smart-tagging" })).toBeInTheDocument();
  });
});
