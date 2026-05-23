/**
 * Mounts the operations web UI onto the worker's existing Fastify app.
 *
 * This is the opt-in seam: `main.ts` calls `mountUi` only when the UI is
 * enabled (T7). When it isn't, none of this runs — no static routes, no SPA
 * fallback — so the worker behaves exactly as it does today.
 *
 * Serves the Vite build (`web/dist`) at `/`, with a client-side-routing
 * fallback: any GET that isn't a built asset, an `/api` call, or an `/auth`
 * call returns `index.html` so deep links like `/dashboard` load the SPA.
 * `/api` and `/auth` 404 as JSON so missing endpoints surface as errors, not
 * a silent HTML page.
 */
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

export interface MountUiOptions {
  /** Absolute path to the built SPA (web/dist). */
  readonly distDir: string;
}

/** Paths owned by the backend; never served the SPA fallback. */
function isBackendPath(url: string): boolean {
  return url.startsWith("/api") || url.startsWith("/auth") || url === "/healthz";
}

export async function mountUi(app: FastifyInstance, opts: MountUiOptions): Promise<void> {
  await app.register(fastifyStatic, { root: opts.distDir, prefix: "/" });

  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !isBackendPath(req.url)) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "not found", path: req.url });
  });
}
