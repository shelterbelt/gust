import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";

import { z } from "zod";

export const HistoryStateSchema = z.object({
  accountEmail: z.string().min(1),
  lastHistoryId: z.string().min(1),
  lastProcessedAt: z.string().min(1),
});

export type HistoryState = z.infer<typeof HistoryStateSchema>;

export class HistoryStateStore {
  constructor(private readonly path: string) {}

  async read(): Promise<HistoryState | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    return HistoryStateSchema.parse(JSON.parse(raw));
  }

  async write(state: HistoryState): Promise<void> {
    const validated = HistoryStateSchema.parse(state);
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(validated, null, 2));
    await rename(tmp, this.path);
  }
}
