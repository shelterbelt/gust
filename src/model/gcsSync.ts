/**
 * Keep a local model artifact in sync with a `gs://` object, so the worker
 * can promote a model by reuploading to the bucket — no restart, no rebuild.
 *
 * This is the cloud counterpart to {@link ModelHotReloader}'s fs.watch: it
 * polls the object's generation (a monotonic id GCS bumps on every overwrite)
 * and, when it changes, downloads the new artifact to the same local path the
 * reloader loads from and invokes `onChange` (wired to `reloader.reload()` in
 * main). Reusing reload() means the corrupt-artifact-keeps-previous-model
 * handling lives in exactly one place.
 */
import { downloadObject, getGeneration, type ObjectStore } from "../cloud/objectStore.js";
import type { Logger } from "../pubsub/worker.js";

/** Default model poll cadence when GST_MODEL_POLL_SECONDS is unset/invalid. */
const DEFAULT_POLL_INTERVAL_MS = 30_000;

/**
 * Resolve the model poll interval (ms) from GST_MODEL_POLL_SECONDS. A positive
 * integer number of seconds is honored; anything else (unset, non-numeric,
 * zero, negative) falls back to the 30s default.
 */
export function resolvePollIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env.GST_MODEL_POLL_SECONDS;
  if (raw === undefined) return DEFAULT_POLL_INTERVAL_MS;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_POLL_INTERVAL_MS;
  return Math.floor(seconds) * 1000;
}

export interface GcsModelSyncDeps {
  /** Source object, e.g. gs://gst-artifacts/models/current.json. */
  readonly uri: string;
  /** Local path to write to — the same path the ModelHotReloader loads. */
  readonly destPath: string;
  /** Invoked after a fresh download (typically `() => reloader.reload()`). */
  readonly onChange: () => Promise<void>;
  readonly logger: Logger;
  /** Poll interval. Default 30s. */
  readonly intervalMs?: number;
  /** Injectable for tests; defaults to the real GCS client. */
  readonly store?: ObjectStore;
}

export class GcsModelSync {
  private timer?: NodeJS.Timeout;
  private lastGeneration?: string;
  private polling = false;

  constructor(private readonly deps: GcsModelSyncDeps) {}

  /**
   * Record the generation of the artifact already on disk (downloaded by
   * main before the initial model load) so the first poll doesn't redundantly
   * re-download and reload an unchanged object.
   */
  async primeBaseline(): Promise<void> {
    this.lastGeneration = await getGeneration(this.deps.uri, this.deps.store);
  }

  start(): void {
    const intervalMs = this.deps.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.poll();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One poll cycle: download + onChange iff the object generation changed. */
  async poll(): Promise<void> {
    if (this.polling) return; // skip if a previous slow poll is still running
    this.polling = true;
    try {
      const generation = await getGeneration(this.deps.uri, this.deps.store);
      if (generation === this.lastGeneration) return;
      await downloadObject(this.deps.uri, this.deps.destPath, this.deps.store);
      await this.deps.onChange();
      this.lastGeneration = generation;
      this.deps.logger.info({ uri: this.deps.uri, generation }, "synced model from GCS");
    } catch (err) {
      this.deps.logger.error(
        { err: (err as Error).message, uri: this.deps.uri },
        "GCS model sync failed; keeping current model",
      );
    } finally {
      this.polling = false;
    }
  }
}
