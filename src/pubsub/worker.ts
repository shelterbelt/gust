import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { z } from "zod";

import type { GmailClient } from "../gmail/client.js";
import type { HistoryStateStore } from "./state.js";

/**
 * The Gmail Pub/Sub notification payload: a base64-encoded JSON blob
 * with the email address and Gmail's current historyId at publish time.
 */
const NotificationSchema = z.object({
  emailAddress: z.string().min(1),
  historyId: z.union([z.string(), z.number()]).transform((v) => String(v)),
});
export type GmailNotification = z.infer<typeof NotificationSchema>;

/** Narrow Pub/Sub surface — production wires this to @google-cloud/pubsub. */
export interface PubsubMessage {
  readonly id: string;
  readonly data: Buffer;
  ack(): void;
  nack(): void;
}

export interface PubsubSubscription {
  on(
    event: "message",
    handler: (msg: PubsubMessage) => void | Promise<void>,
  ): void;
  on(event: "error", handler: (err: Error) => void): void;
  close(): Promise<void>;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Throw this from the pipeline callback to signal a non-retriable error. */
export class PermanentError extends Error {
  override readonly name = "PermanentError";
}

export interface WorkerDeps {
  subscription: PubsubSubscription;
  gmail: GmailClient;
  state: HistoryStateStore;
  pipeline: (messageId: string) => Promise<void>;
  watchedAccount: string;
  deadletterPath: string;
  logger: Logger;
  now?: () => Date;
}

/** Inputs to {@link processNotification} — the worker's processing core. */
export interface ProcessNotificationDeps {
  gmail: GmailClient;
  state: HistoryStateStore;
  pipeline: (messageId: string) => Promise<void>;
  watchedAccount: string;
  logger: Logger;
  now?: () => Date;
}

/**
 * Process one Gmail history notification: list the messages added since the
 * last cursor (falling back to the notification's historyId), run the pipeline
 * on each, then advance the cursor.
 *
 * Extracted from {@link Worker.handle} so the ops-UI deadletter retry can
 * replay a deadlettered notification through the *exact* same path the live
 * worker uses — no second implementation to drift. The caller owns transport
 * concerns (validation, account check, ack/nack/deadletter).
 */
export async function processNotification(
  notification: GmailNotification,
  deps: ProcessNotificationDeps,
): Promise<{ processed: number }> {
  const now = deps.now ?? (() => new Date());
  const current = await deps.state.read();
  const startHistoryId = current?.lastHistoryId ?? notification.historyId;

  const newMessages = await deps.gmail.listAddedMessagesSince(startHistoryId);
  deps.logger.info(
    { startHistoryId, newCount: newMessages.length },
    "processing gmail notification",
  );

  for (const ref of newMessages) {
    await deps.pipeline(ref.id);
  }

  await deps.state.write({
    accountEmail: deps.watchedAccount,
    lastHistoryId: notification.historyId,
    lastProcessedAt: now().toISOString(),
  });

  return { processed: newMessages.length };
}

export class Worker {
  private readonly now: () => Date;

  constructor(private readonly deps: WorkerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    this.deps.subscription.on("message", (msg) => this.handle(msg));
    this.deps.subscription.on("error", (err) => {
      this.deps.logger.error({ err: err.message }, "pubsub subscription error");
    });
  }

  async stop(): Promise<void> {
    await this.deps.subscription.close();
  }

  /**
   * Per-message handler. Validates the notification, fetches new
   * messageIds via Gmail history, calls the pipeline on each, persists
   * the new cursor, then acks. Validation errors and PermanentErrors
   * are deadlettered and acked (so they don't redeliver forever);
   * everything else nacks for Pub/Sub-driven retry.
   */
  async handle(msg: PubsubMessage): Promise<void> {
    let notification: GmailNotification;
    try {
      const json: unknown = JSON.parse(msg.data.toString("utf8"));
      notification = NotificationSchema.parse(json);
    } catch (err) {
      await this.deadletter(msg, "invalid_payload", err);
      msg.ack();
      return;
    }

    if (notification.emailAddress !== this.deps.watchedAccount) {
      this.deps.logger.warn(
        { msgId: msg.id, account: notification.emailAddress },
        "ignoring notification for unwatched account",
      );
      msg.ack();
      return;
    }

    try {
      await processNotification(notification, {
        gmail: this.deps.gmail,
        state: this.deps.state,
        pipeline: this.deps.pipeline,
        watchedAccount: this.deps.watchedAccount,
        logger: this.deps.logger,
        now: this.now,
      });
      msg.ack();
    } catch (err) {
      if (err instanceof PermanentError) {
        await this.deadletter(msg, "permanent", err);
        msg.ack();
      } else {
        this.deps.logger.warn(
          { msgId: msg.id, err: (err as Error).message },
          "transient failure; nacking for redelivery",
        );
        msg.nack();
      }
    }
  }

  private async deadletter(
    msg: PubsubMessage,
    kind: string,
    err: unknown,
  ): Promise<void> {
    const entry = {
      ts: this.now().toISOString(),
      msgId: msg.id,
      kind,
      error: err instanceof Error ? err.message : String(err),
      payload: safeBase64(msg.data),
    };
    try {
      await mkdir(dirname(this.deps.deadletterPath), { recursive: true });
      await appendFile(this.deps.deadletterPath, JSON.stringify(entry) + "\n");
    } catch (writeErr) {
      this.deps.logger.error(
        { err: (writeErr as Error).message, msgId: msg.id },
        "failed to append to deadletter log",
      );
    }
    this.deps.logger.warn(entry, "deadlettered pubsub message");
  }
}

function safeBase64(buf: Buffer): string {
  // Bound the deadletter entry size in case of a giant payload.
  const slice = buf.byteLength > 4096 ? buf.subarray(0, 4096) : buf;
  return slice.toString("base64");
}
