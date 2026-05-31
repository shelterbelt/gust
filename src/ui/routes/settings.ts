/**
 * Runtime settings (guarded).
 *
 *   GET /api/settings           → { dryRun }   (the live, effective value)
 *   PUT /api/settings/dry-run   → set + persist, returns { dryRun }
 *
 * `setDryRun` updates the in-memory DryRunState the pipeline reads *and*
 * persists the override (so the flip survives a restart) — wired in main.ts.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

import type { DryRunState } from "../overrides.js";

export interface SettingsDeps {
  readonly dryRun: Pick<DryRunState, "get">;
  /** Update the runtime value and persist it. */
  readonly setDryRun: (value: boolean) => Promise<void>;
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  deps: SettingsDeps,
  guard: preHandlerHookHandler,
): void {
  app.get("/api/settings", { preHandler: guard }, async () => ({
    dryRun: deps.dryRun.get(),
  }));

  app.put<{ Body: { dryRun?: unknown } }>(
    "/api/settings/dry-run",
    { preHandler: guard },
    async (req, reply) => {
      const value = req.body?.dryRun;
      if (typeof value !== "boolean") {
        return reply.code(400).send({ error: "dryRun must be a boolean" });
      }
      await deps.setDryRun(value);
      return { dryRun: deps.dryRun.get() };
    },
  );
}
