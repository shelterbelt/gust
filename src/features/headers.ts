import type { MessageHeader } from "../gmail/types.js";

const EMAIL_RE = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;

export function getHeader(
  headers: readonly MessageHeader[] | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === target) return h.value;
  }
  return undefined;
}

export function extractSender(fromValue: string): {
  address: string | undefined;
  domain: string | undefined;
} {
  const m = EMAIL_RE.exec(fromValue);
  if (!m) return { address: undefined, domain: undefined };
  const address = m[1]!.toLowerCase();
  const atIndex = address.indexOf("@");
  const domain = atIndex >= 0 ? address.slice(atIndex + 1) : undefined;
  return { address, domain };
}
