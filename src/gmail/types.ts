export interface GmailLabel {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

export interface MessageRef {
  readonly id: string;
  readonly threadId: string;
}

export interface MessageHeader {
  readonly name: string;
  readonly value: string;
}

export interface MessagePayload {
  readonly mimeType?: string;
  readonly headers?: readonly MessageHeader[];
  readonly body?: { data?: string; size?: number; attachmentId?: string };
  readonly parts?: readonly MessagePayload[];
}

export interface GmailMessage {
  readonly id: string;
  readonly threadId: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly payload?: MessagePayload;
  readonly historyId?: string;
  readonly internalDate?: string;
}

export interface WatchResponse {
  readonly historyId: string;
  readonly expiration: string;
}

export interface HistoryMessageEntry {
  readonly message: MessageRef;
}

export interface HistoryRecord {
  readonly id: string;
  readonly messagesAdded?: readonly HistoryMessageEntry[];
}

export interface HistoryListResponse {
  readonly history?: readonly HistoryRecord[];
  readonly nextPageToken?: string;
  readonly historyId?: string;
}

export type MessageFormat = "minimal" | "metadata" | "full" | "raw";
