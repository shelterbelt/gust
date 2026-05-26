/**
 * Resolve a labelId to its display name + decision threshold from the loaded
 * model.
 *
 * The model already carries `{ id, name, threshold }` per label
 * (model/types.ts), so the assessment store can record both at capture time
 * without a Gmail labels.list round-trip — and the recorded value reflects the
 * threshold in force *when the message was assessed* (the honest one for the
 * detail view), surviving later model/threshold changes.
 */
import type { Model } from "./types.js";

export interface LabelInfo {
  readonly name: string;
  readonly threshold: number;
}

export function labelInfoIndex(model: Model): Map<string, LabelInfo> {
  const index = new Map<string, LabelInfo>();
  for (const label of model.labels) {
    index.set(label.id, { name: label.name, threshold: label.threshold });
  }
  return index;
}
