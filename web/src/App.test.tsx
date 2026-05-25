import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App.js";

beforeEach(() => {
  // App mounts the Dashboard, which fetches /api/health; keep it pending.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("renders the ops-console shell", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "gmail-smart-tagging" })).toBeInTheDocument();
  });

  it("renders navigation to all pages", () => {
    render(<App />);
    expect(screen.getByRole("link", { name: "Dashboard" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reviewed Mail" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Deadletter" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Operations" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Training" })).toBeInTheDocument();
  });
});
