/**
 * GCS implementation of the {@link ObjectStore} seam. Kept narrow: it wraps
 * only the two operations the runtime needs (download + generation). The real
 * client authenticates via Application Default Credentials — GKE Workload
 * Identity in production, the same path `@google-cloud/pubsub` already uses.
 *
 * Scheme dispatch and the injectable module-level helpers live in
 * `./objectStore.ts`; this file only knows about `gs://`.
 */
import { Storage } from "@google-cloud/storage";

import type { ObjectLocation, ObjectStore } from "./objectStore.js";

/** True when `value` is a `gs://…` URI. */
export function isGsUri(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("gs://");
}

/** Parse `gs://bucket/object/key` into its bucket and object parts. */
export function parseGsUri(uri: string): ObjectLocation {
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
