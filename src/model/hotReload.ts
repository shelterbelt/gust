/**
 * Hot-reload the runtime's active Model when its file on disk changes.
 *
 * Production usage: `models/current.json` is a symlink to the promoted
 * `models/model-v{N}.json`. To promote a new model, atomically point the
 * symlink at a new target (`ln -sfn model-v2.json models/current.json`).
 * The watcher debounces fs events, attempts to load the new artifact, and
 * swaps it into the shared ModelHolder. A corrupt or partial artifact
 * logs an error and leaves the previous model in place.
 *
 * In-flight predict() calls naturally complete against whichever Model
 * reference they captured — swap() only updates the holder's pointer.
 */

import { type FSWatcher, watch as fsWatch } from "node:fs";
import { basename, dirname } from "node:path";

import { loadModel } from "./load.js";
import type { Model } from "./types.js";
import type { Logger } from "../pubsub/worker.js";

/** Mutable holder so callers can grab the latest Model at predict time. */
export class ModelHolder {
  constructor(private model: Model) {}

  get(): Model {
    return this.model;
  }

  /** Atomically swap in a new model; returns the previous one. */
  swap(next: Model): Model {
    const prev = this.model;
    this.model = next;
    return prev;
  }
}

export interface HotReloaderDeps {
  /** Path to the watched artifact (typically models/current.json). */
  readonly path: string;
  readonly holder: ModelHolder;
  readonly logger: Logger;
  /** Debounce window for coalescing fs events. Default 200ms. */
  readonly debounceMs?: number;
}

export class ModelHotReloader {
  private watcher?: FSWatcher;
  private debounceTimer?: NodeJS.Timeout;

  constructor(private readonly deps: HotReloaderDeps) {}

  start(): void {
    const dir = dirname(this.deps.path);
    const file = basename(this.deps.path);
    const debounceMs = this.deps.debounceMs ?? 200;

    this.watcher = fsWatch(dir, (_event, filename) => {
      if (filename !== file) return;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        void this.reload();
      }, debounceMs);
    });
  }

  stop(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** Force a reload now (exposed for tests + manual triggering). */
  async reload(): Promise<void> {
    try {
      const next = await loadModel(this.deps.path);
      const prev = this.deps.holder.swap(next);
      this.deps.logger.info(
        { from: prev.modelVersion, to: next.modelVersion, path: this.deps.path },
        "hot-reloaded model",
      );
    } catch (err) {
      this.deps.logger.error(
        { err: (err as Error).message, path: this.deps.path },
        "model hot-reload failed; keeping previous model",
      );
    }
  }
}
