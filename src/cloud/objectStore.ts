/**
 * Object storage for pulling runtime inputs (config + model + eval) from an S3
 * bucket. The runtime depends only on this module: it speaks a tiny
 * {@link ObjectStore} interface, so call sites stay backend-agnostic and tests
 * inject a recording fake instead of a real S3 client. (GCS was supported
 * behind this seam during the migration; it was removed once storage moved to
 * S3 — the interface stays generic so another backend could slot in.)
 *
 * A non-URI value (a local filesystem path or undefined) is *not* an object
 * URI — callers treat it as a local path, preserving today's default behavior.
 */
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { createS3Store, isS3Uri, parseS3Uri } from "./s3.js";

/** A bucket + object key. */
export interface ObjectLocation {
  bucket: string;
  object: string;
}

/**
 * The slice of object storage the runtime uses. Two operations: fetch the
 * bytes, and read a change token that differs after every overwrite (the S3
 * ETag) so a poller can detect a new model.
 */
export interface ObjectStore {
  download(loc: ObjectLocation, destPath: string): Promise<void>;
  /** A token that changes on every overwrite. Compared only for equality. */
  getGeneration(loc: ObjectLocation): Promise<string>;
}

/** True when `value` is an `s3://` URI (vs a local path or undefined). */
export function isObjectUri(value: string | undefined): value is string {
  return isS3Uri(value);
}

/** Parse an `s3://` URI into its bucket and object parts. */
export function parseObjectUri(uri: string): ObjectLocation {
  if (isS3Uri(uri)) return parseS3Uri(uri);
  throw new Error(`Not an object-store URI (expected s3://): ${uri}`);
}

// Built lazily on first real use. Injecting a store (tests, or an explicit
// override) bypasses this entirely.
let cachedStore: ObjectStore | undefined;

function resolveStore(uri: string): ObjectStore {
  if (!isS3Uri(uri)) {
    throw new Error(`Not an object-store URI (expected s3://): ${uri}`);
  }
  if (!cachedStore) cachedStore = createS3Store();
  return cachedStore;
}

/**
 * Download an `s3://` object to a local path, creating the destination's parent
 * directory first. (The deployed worker image has no `models/` dir, so the
 * model mirror would otherwise ENOENT on the write.)
 */
export async function downloadObject(
  uri: string,
  destPath: string,
  store: ObjectStore = resolveStore(uri),
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  await store.download(parseObjectUri(uri), destPath);
}

/** Read the current change token of an `s3://` object. */
export async function getGeneration(
  uri: string,
  store: ObjectStore = resolveStore(uri),
): Promise<string> {
  return store.getGeneration(parseObjectUri(uri));
}
