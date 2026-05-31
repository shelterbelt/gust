import { describe, expect, it } from "vitest";

import { buildHealthApp, type HealthProvider, type HealthSnapshot } from "../../src/server.js";

function makeProvider(snapshot: HealthSnapshot): HealthProvider {
  return { snapshot: async () => snapshot };
}

describe("GET /healthz", () => {
  it("returns 200 with the documented snapshot shape", async () => {
    const app = buildHealthApp(
      makeProvider({
        ok: true,
        modelVersion: 7,
        lastHistoryId: "12345",
        lastProcessedAt: "2026-05-17T12:00:00.000Z",
      }),
    );
    try {
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toEqual({
        ok: true,
        modelVersion: 7,
        lastHistoryId: "12345",
        lastProcessedAt: "2026-05-17T12:00:00.000Z",
      });
    } finally {
      await app.close();
    }
  });

  it("returns null history fields when state file is empty", async () => {
    const app = buildHealthApp(
      makeProvider({
        ok: true,
        modelVersion: 1,
        lastHistoryId: null,
        lastProcessedAt: null,
      }),
    );
    try {
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as HealthSnapshot;
      expect(body.lastHistoryId).toBeNull();
      expect(body.lastProcessedAt).toBeNull();
    } finally {
      await app.close();
    }
  });
});
