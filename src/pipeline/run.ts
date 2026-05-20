/**
 * The single entry point that the Pub/Sub worker and the manual reclassify
 * CLI both call.
 *
 * runPipeline(messageId, deps):
 *   1. Fetch the full message from Gmail (format='full' — body is needed
 *      for featurization).
 *   2. Extract features via the TS featurizer (T13).
 *   3. Predict per-label scores + applied flags via T14.
 *   4. Apply additively via T16.
 *
 * Returns the apply result so callers (CLIs, tests) can inspect what
 * happened without re-reading the log.
 */

import { extractFeatures } from "../features/extract.js";
import type { GmailClient } from "../gmail/client.js";
import { predict } from "../model/predict.js";
import type { Model } from "../model/types.js";
import { applyPredictions, type ApplyResult } from "./apply.js";
import type { Logger } from "../pubsub/worker.js";

export interface RunPipelineDeps {
  readonly gmail: GmailClient;
  readonly model: Model;
  readonly logger: Logger;
  readonly dryRun?: boolean;
}

export async function runPipeline(
  messageId: string,
  deps: RunPipelineDeps,
): Promise<ApplyResult> {
  const message = await deps.gmail.getMessage(messageId, "full");
  const features = extractFeatures(message);
  const predictions = predict(features, deps.model);
  return applyPredictions(message, predictions, {
    gmail: deps.gmail,
    logger: deps.logger,
    modelVersion: deps.model.modelVersion,
    dryRun: deps.dryRun,
  });
}
