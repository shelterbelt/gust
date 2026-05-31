/**
 * Runtime operational overrides — currently just `dryRun`.
 *
 * `cfg.dryRun` is read once at boot from the (GCS) config; the ops UI needs to
 * flip it without rewriting that artifact. `DryRunState` is the in-memory value
 * the pipeline reads on every classification; `OverridesStore` persists it to
 * `<state>/overrides.json` (next to `history.json`) so a flip survives a
 * restart. At boot the effective value is `override.dryRun ?? cfg.dryRun`.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface Overrides {
  readonly dryRun?: boolean;
}

/** Mutable holder the pipeline reads each classification. */
export class DryRunState {
  constructor(private value: boolean) {}

  get(): boolean {
    return this.value;
  }

  set(value: boolean): void {
    this.value = value;
  }
}

export class OverridesStore {
  constructor(private readonly path: string) {}

  /** Read overrides; a missing, corrupt, or ill-typed file yields `{}`. */
  async read(): Promise<Overrides> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
    try {
      const obj = JSON.parse(text) as { dryRun?: unknown };
      return typeof obj.dryRun === "boolean" ? { dryRun: obj.dryRun } : {};
    } catch {
      return {};
    }
  }

  /** Persist the dryRun override (temp + rename for atomicity). */
  async writeDryRun(dryRun: boolean): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ dryRun }) + "\n");
    await rename(tmp, this.path);
  }
}
