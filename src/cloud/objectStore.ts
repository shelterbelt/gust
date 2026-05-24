/**
 * Scheme-aware object storage for pulling runtime inputs (config + model +
 * eval) from a bucket. The runtime depends only on this module: it speaks a
 * tiny {@link ObjectStore} interface and dispatches on the URI scheme, so the
 * same call sites work against `gs://` (GCS) or `s3://` (S3) without caring
 * which. Concrete clients live in `./gcs.ts` and `./s3.ts`; tests inject a
 * recording fake and never construct a real cloud client.
 *
 * A non-URI value (a local filesystem path or undefined) is *not* an object
 * URI — callers treat it as a local path, preserving today's default behavior.
 */
import { createGcsStore, isGsUri, parseGsUri } from "./gcs.js";
import { createS3Store, isS3Uri, parseS3Uri } from "./s3.js";

/** A bucket + object key, scheme-independent. */
export interface ObjectLocation {
  bucket: string;
  object: string;
}

/**
 * The slice of object storage the runtime uses. Two operations: fetch the
 * bytes, and read a change token that differs after every overwrite (GCS
 * generation / S3 ETag) so a poller can detect a new model.
 */
export interface ObjectStore {
  download(loc: ObjectLocation, destPath: string): Promise<void>;
  /** A token that changes on every overwrite. Compared only for equality. */
  getGeneration(loc: ObjectLocation): Promise<string>;
}

/** True when `value` is a `gs://` or `s3://` URI (vs a local path or undefined). */
export function isObjectUri(value: string | undefined): value is string {
  return isGsUri(value) || isS3Uri(value);
}

/** Parse a `gs://` or `s3://` URI into its bucket and object parts. */
export function parseObjectUri(uri: string): ObjectLocation {
  if (isGsUri(uri)) return parseGsUri(uri);
  if (isS3Uri(uri)) return parseS3Uri(uri);
  throw new Error(`Not an object-store URI (expected gs:// or s3://): ${uri}`);
}

// One client per scheme, built lazily on first real use. Injecting a store
// (tests, or an explicit override) bypasses this entirely.
const storeCache = new Map<"gs" | "s3", ObjectStore>();

function resolveStore(uri: string): ObjectStore {
  const scheme = isGsUri(uri) ? "gs" : isS3Uri(uri) ? "s3" : undefined;
  if (!scheme) {
    throw new Error(`Not an object-store URI (expected gs:// or s3://): ${uri}`);
  }
  let store = storeCache.get(scheme);
  if (!store) {
    store = scheme === "gs" ? createGcsStore() : createS3Store();
    storeCache.set(scheme, store);
  }
  return store;
}

/** Download a `gs://` or `s3://` object to a local path. */
export async function downloadObject(
  uri: string,
  destPath: string,
  store: ObjectStore = resolveStore(uri),
): Promise<void> {
  await store.download(parseObjectUri(uri), destPath);
}

/** Read the current change token of a `gs://` or `s3://` object. */
export async function getGeneration(
  uri: string,
  store: ObjectStore = resolveStore(uri),
): Promise<string> {
  return store.getGeneration(parseObjectUri(uri));
}
