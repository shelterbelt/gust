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
 * Returns the apply result plus the fetched message and per-label predictions
 * so callers (CLIs, tests, the assessment store) can inspect or record what
 * happened without re-reading the log. The extra fields are additive — callers
 * that only need the ApplyResult can ignore them.
 */

import { extractFeatures } from "../features/extract.js";
import type { GmailClient } from "../gmail/client.js";
import type { GmailMessage } from "../gmail/types.js";
import { predict, type LabelPrediction } from "../model/predict.js";
import type { Model } from "../model/types.js";
import { applyPredictions, type ApplyResult } from "./apply.js";
import type { Logger } from "../pubsub/worker.js";

export interface RunPipelineDeps {
  readonly gmail: GmailClient;
  readonly model: Model;
  readonly logger: Logger;
  readonly dryRun?: boolean;
}

export interface PipelineOutcome extends ApplyResult {
  /** The full message fetched for featurization — source of subject/sender/snippet. */
  readonly message: GmailMessage;
  /** Per-label scores + applied flags — source of the recorded assessment scores. */
  readonly predictions: readonly LabelPrediction[];
}

export async function runPipeline(
  messageId: string,
  deps: RunPipelineDeps,
): Promise<PipelineOutcome> {
  const message = await deps.gmail.getMessage(messageId, "full");
  const features = extractFeatures(message);
  const predictions = predict(features, deps.model);
  const result = await applyPredictions(message, predictions, {
    gmail: deps.gmail,
    logger: deps.logger,
    modelVersion: deps.model.modelVersion,
    dryRun: deps.dryRun,
  });
  return { ...result, message, predictions };
}
