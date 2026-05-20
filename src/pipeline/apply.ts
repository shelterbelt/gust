/**
 * Apply predicted labels to a Gmail message — additively.
 *
 * SPEC boundary: this is the only place in the runtime that asks Gmail to
 * modify a message, and it does so exclusively via GmailClient.addLabels
 * which has no removeLabelIds parameter. The flow filters predicted labels
 * against what is already present on the message, then sends only the diff.
 * If the diff is empty, no API call is made.
 *
 * The classifier always runs upstream — there is no skip-on-prior-label
 * early-exit. A message that already carries some user labels can still
 * pick up additional predicted labels here.
 */

import type { GmailClient } from "../gmail/client.js";
import type { GmailMessage } from "../gmail/types.js";
import type { LabelPrediction } from "../model/predict.js";
import type { Logger } from "../pubsub/worker.js";

export interface ApplyDeps {
  readonly gmail: GmailClient;
  readonly logger: Logger;
  readonly modelVersion: number;
  readonly dryRun?: boolean;
}

export interface ApplyResult {
  /** Predicted labels whose score met their per-label threshold. */
  readonly proposed: readonly string[];
  /** Of `proposed`, those already on the message. Never re-applied. */
  readonly alreadyPresent: readonly string[];
  /** Labels actually sent to Gmail. Empty in dry-run mode. */
  readonly applied: readonly string[];
}

export async function applyPredictions(
  message: GmailMessage,
  predictions: readonly LabelPrediction[],
  deps: ApplyDeps,
): Promise<ApplyResult> {
  const current = new Set<string>(message.labelIds ?? []);

  const proposed: string[] = [];
  const alreadyPresent: string[] = [];
  for (const p of predictions) {
    if (!p.applied) continue;
    proposed.push(p.labelId);
    if (current.has(p.labelId)) {
      alreadyPresent.push(p.labelId);
    }
  }
  const toApply = proposed.filter((id) => !current.has(id));

  let applied: string[] = [];
  if (toApply.length > 0 && !deps.dryRun) {
    await deps.gmail.addLabels(message.id, toApply);
    applied = toApply;
  }

  deps.logger.info(
    {
      messageId: message.id,
      modelVersion: deps.modelVersion,
      dryRun: deps.dryRun === true,
      predictions: predictions.map((p) => ({
        labelId: p.labelId,
        score: p.score,
        applied: p.applied,
      })),
      proposed,
      alreadyPresent,
      applied,
    },
    "applied predictions",
  );

  return { proposed, alreadyPresent, applied };
}
