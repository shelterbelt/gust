/**
 * Resolve a labelId to its human display name from the loaded model.
 *
 * The model already carries `{ id, name }` per label (model/types.ts), so the
 * assessment store can record the name at capture time without a Gmail
 * labels.list round-trip — and historical rows survive a later label rename.
 */
import type { Model } from "./types.js";

export function labelNameIndex(model: Model): Map<string, string> {
  const index = new Map<string, string>();
  for (const label of model.labels) index.set(label.id, label.name);
  return index;
}
