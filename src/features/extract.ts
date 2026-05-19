/**
 * TypeScript port of training/prepare.py's extract_features.
 *
 * MUST match the Python implementation byte-for-byte for every fixture in
 * tests/fixtures/messages/. The featurization contract is documented in
 * training/prepare.py's module docstring; both languages share that spec
 * and the parity test asserts identical output on the fixture corpus.
 */

import type { GmailMessage } from "../gmail/types.js";
import { extractSender, getHeader } from "./headers.js";
import { dequote, extractBody } from "./text.js";

export const FEATURIZATION_VERSION = 1;

const TOKEN_RE = /[A-Za-z][A-Za-z0-9]+/g;
const LIST_ID_VALUE_RE = /<([^>]+)>/;

const TOKEN_MIN_LEN = 2;
const TOKEN_MAX_LEN = 30;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const t = m[0];
    if (t.length >= TOKEN_MIN_LEN && t.length <= TOKEN_MAX_LEN) {
      out.push(t.toLowerCase());
    }
  }
  return out;
}

export function extractFeatures(message: GmailMessage): Record<string, number> {
  const counts: Record<string, number> = {};
  const bump = (key: string): void => {
    counts[key] = (counts[key] ?? 0) + 1;
  };

  const headers = message.payload?.headers;
  const subject = getHeader(headers, "Subject") ?? "";
  const body = dequote(extractBody(message.payload));

  for (const tok of tokenize(`${subject} ${body}`)) {
    bump(`tok:${tok}`);
  }

  const fromValue = getHeader(headers, "From");
  if (fromValue) {
    const { address, domain } = extractSender(fromValue);
    if (address) bump(`addr:${address}`);
    if (domain) bump(`dom:${domain}`);
  }

  const listId = getHeader(headers, "List-Id");
  if (listId) {
    bump("hdr:list-id");
    const m = LIST_ID_VALUE_RE.exec(listId);
    if (m) bump(`lid:${m[1]!.toLowerCase()}`);
  }

  if (getHeader(headers, "List-Unsubscribe") !== undefined) {
    bump("hdr:list-unsubscribe");
  }

  return counts;
}
