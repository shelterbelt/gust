// `he` is a CommonJS module whose exports go through a UMD wrapper that Node's
// ESM named-export detector can't see, so `import { decode } from "he"` throws
// under native node (tsx papers over it, native node and the build output do
// not). Import the default and destructure to stay interop-safe everywhere.
import he from "he";

const { decode: decodeHtmlEntities } = he;

import type { MessagePayload } from "../gmail/types.js";

const HTML_SCRIPT_STYLE_RE = /<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const WHITESPACE_RE = /\s+/g;
const ON_WROTE_RE = /^\s*On .+ wrote:\s*$/;

export function decodeBody(part: MessagePayload): string {
  const data = part.body?.data;
  if (!data) return "";
  return Buffer.from(data, "base64url").toString("utf-8");
}

function findPart(
  payload: MessagePayload | undefined,
  mimeType: string,
): MessagePayload | undefined {
  if (!payload) return undefined;
  if (payload.mimeType === mimeType && payload.body?.data) return payload;
  for (const part of payload.parts ?? []) {
    const found = findPart(part, mimeType);
    if (found) return found;
  }
  return undefined;
}

export function cleanHtml(raw: string): string {
  const noScripts = raw.replace(HTML_SCRIPT_STYLE_RE, " ");
  const stripped = noScripts.replace(HTML_TAG_RE, " ");
  const decoded = decodeHtmlEntities(stripped);
  return decoded.replace(WHITESPACE_RE, " ").trim();
}

export function extractBody(payload: MessagePayload | undefined): string {
  const plain = findPart(payload, "text/plain");
  if (plain) return decodeBody(plain);
  const html = findPart(payload, "text/html");
  if (html) return cleanHtml(decodeBody(html));
  return "";
}

export function dequote(body: string): string {
  const kept: string[] = [];
  for (const line of body.split("\n")) {
    if (line.trimStart().startsWith(">")) continue;
    if (ON_WROTE_RE.test(line)) break;
    kept.push(line);
  }
  return kept.join("\n").trim();
}
