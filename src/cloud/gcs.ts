/**
 * Minimal GCS access for pulling runtime inputs (config + model) from a
 * bucket. Kept deliberately narrow: a small {@link ObjectStore} interface
 * wraps the only two operations the runtime needs, so tests inject a fake
 * and never construct a real `@google-cloud/storage` client. The real client
 * authenticates via Application Default Credentials — i.e. GKE Workload
 * Identity in production, the same path `@google-cloud/pubsub` already uses.
 */
import { Storage } from "@google-cloud/storage";

export interface GsLocation {
  bucket: string;
  object: string;
}

/** True when `value` is a `gs://…` URI (vs a local path or undefined). */
export function isGsUri(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("gs://");
}

/** Parse `gs://bucket/object/key` into its bucket and object parts. */
export function parseGsUri(uri: string): GsLocation {
  if (!uri.startsWith("gs://")) {
    throw new Error(`Not a gs:// URI: ${uri}`);
  }
  const rest = uri.slice("gs://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    throw new Error(`Malformed gs:// URI (expected gs://bucket/object): ${uri}`);
  }
  return { bucket: rest.slice(0, slash), object: rest.slice(slash + 1) };
}

/**
 * The slice of GCS the runtime uses. Lets tests pass a recording fake without
 * depending on the googleapis storage types.
 */
export interface ObjectStore {
  download(loc: GsLocation, destPath: string): Promise<void>;
  /** Object generation — a monotonic id that changes on every overwrite. */
  getGeneration(loc: GsLocation): Promise<string>;
}

export function createGcsStore(): ObjectStore {
  const storage = new Storage();
  return {
    async download(loc, destPath) {
      await storage.bucket(loc.bucket).file(loc.object).download({ destination: destPath });
    },
    async getGeneration(loc) {
      const [metadata] = await storage.bucket(loc.bucket).file(loc.object).getMetadata();
      return String(metadata.generation ?? "");
    },
  };
}

let cachedStore: ObjectStore | undefined;
function defaultStore(): ObjectStore {
  if (!cachedStore) cachedStore = createGcsStore();
  return cachedStore;
}

/** Download a `gs://` object to a local path. */
export async function downloadObject(
  uri: string,
  destPath: string,
  store: ObjectStore = defaultStore(),
): Promise<void> {
  await store.download(parseGsUri(uri), destPath);
}

/** Read the current generation of a `gs://` object. */
export async function getGeneration(
  uri: string,
  store: ObjectStore = defaultStore(),
): Promise<string> {
  return store.getGeneration(parseGsUri(uri));
}
