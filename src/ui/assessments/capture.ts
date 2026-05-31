/**
 * Assemble a `NewAssessment` row from a pipeline outcome.
 *
 * Pulls subject/sender from the message headers (reusing the featurizer's
 * header helpers), resolves per-label scores to human names from the model, and
 * carries through the apply decision. Pure + synchronous so it unit-tests
 * without Gmail or a DB.
 */
import { extractSender, getHeader } from "../../features/headers.js";
import type { GmailMessage } from "../../gmail/types.js";
import { labelInfoIndex } from "../../model/labelNames.js";
import type { LabelPrediction } from "../../model/predict.js";
import type { Model } from "../../model/types.js";
import type { ApplyResult } from "../../pipeline/apply.js";
import type { AssessmentSource, LabelScore, NewAssessment } from "./store.js";

export interface CaptureInput {
  readonly messageId: string;
  readonly message: GmailMessage;
  readonly predictions: readonly LabelPrediction[];
  readonly result: ApplyResult;
  readonly model: Model;
  readonly source: AssessmentSource;
  readonly dryRun: boolean;
  /** ISO-8601; the caller's clock at classification time. */
  readonly assessedAt: string;
}

export function toNewAssessment(input: CaptureInput): NewAssessment {
  const { message, model } = input;
  const headers = message.payload?.headers;
  const fromValue = getHeader(headers, "From");
  const { address } = fromValue ? extractSender(fromValue) : { address: undefined };
  const info = labelInfoIndex(model);

  const scores: LabelScore[] = input.predictions.map((p) => {
    const meta = info.get(p.labelId);
    return {
      labelId: p.labelId,
      labelName: meta?.name ?? p.labelId,
      score: p.score,
      threshold: meta?.threshold ?? 0,
      applied: p.applied,
    };
  });

  return {
    messageId: input.messageId,
    threadId: message.threadId,
    assessedAt: input.assessedAt,
    source: input.source,
    modelVersion: model.modelVersion,
    dryRun: input.dryRun,
    subject: getHeader(headers, "Subject"),
    sender: address,
    senderName: fromValue ? displayName(fromValue) : undefined,
    internalDate: message.internalDate,
    snippet: message.snippet,
    proposed: [...input.result.proposed],
    applied: [...input.result.applied],
    alreadyPresent: [...input.result.alreadyPresent],
    scores,
  };
}

/** The display name from a From header, e.g. `"Acme" <a@b.com>` → `Acme`. */
function displayName(fromValue: string): string | undefined {
  const lt = fromValue.indexOf("<");
  if (lt <= 0) return undefined;
  const name = fromValue
    .slice(0, lt)
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  return name.length > 0 ? name : undefined;
}
