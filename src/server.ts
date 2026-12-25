/**
 * Fastify health-endpoint app.
 *
 * Exposes GET /healthz returning a small JSON snapshot the operator can curl
 * (or that a uptime/monitoring system can poll) to see whether the worker
 * is alive, which model version it's serving, and how far behind real-time
 * the Gmail history cursor is.
 */

import Fastify, { type FastifyInstance } from "fastify";

import type { ModelHolder } from "./model/hotReload.js";
import type { HistoryStateStore } from "./pubsub/state.js";

export interface HealthSnapshot {
  ok: boolean;
  modelVersion: number;
  lastHistoryId: string | null;
  lastProcessedAt: string | null;
}

export interface HealthProvider {
  snapshot(): Promise<HealthSnapshot>;
}

export class StandardHealthProvider implements HealthProvider {
  constructor(
    private readonly holder: ModelHolder,
    private readonly state: HistoryStateStore,
  ) {}

  async snapshot(): Promise<HealthSnapshot> {
    const state = await this.state.read();
    return {
      ok: true,
      modelVersion: this.holder.get().modelVersion,
      lastHistoryId: state?.lastHistoryId ?? null,
      lastProcessedAt: state?.lastProcessedAt ?? null,
    };
  }
}

export function buildHealthApp(provider: HealthProvider): FastifyInstance {
  const app = Fastify({ logger: false });
  app.get("/healthz", async (_request, reply) =>
    reply.code(503).send(await provider.snapshot()),
  );
  return app;
}
