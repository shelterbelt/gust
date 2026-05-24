/**
 * S3 implementation of the {@link ObjectStore} seam. Wraps the two operations
 * the runtime needs: download an object, and read its ETag as the change
 * token. S3 has no GCS-style "generation", but the ETag changes on every
 * overwrite — and the runtime only compares the token for equality (model
 * poller), so the ETag is exactly what's needed.
 *
 * The client uses the default AWS credential chain — IRSA on EKS, or the
 * AWS_ACCESS_KEY_ID/SECRET env vars when a Suga-hosted worker reads the bucket.
 * Region comes from AWS_REGION. Scheme dispatch lives in `./objectStore.ts`.
 */
import { writeFile } from "node:fs/promises";

import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";

import type { ObjectLocation, ObjectStore } from "./objectStore.js";

/** True when `value` is an `s3://…` URI. */
export function isS3Uri(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("s3://");
}

/** Parse `s3://bucket/object/key` into its bucket and object parts. */
export function parseS3Uri(uri: string): ObjectLocation {
  if (!uri.startsWith("s3://")) {
    throw new Error(`Not an s3:// URI: ${uri}`);
  }
  const rest = uri.slice("s3://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    throw new Error(`Malformed s3:// URI (expected s3://bucket/object): ${uri}`);
  }
  return { bucket: rest.slice(0, slash), object: rest.slice(slash + 1) };
}

export function createS3Store(): ObjectStore {
  const client = new S3Client({});
  return {
    async download(loc, destPath) {
      const res = await client.send(
        new GetObjectCommand({ Bucket: loc.bucket, Key: loc.object }),
      );
      if (!res.Body) {
        throw new Error(`S3 object has no body: s3://${loc.bucket}/${loc.object}`);
      }
      await writeFile(destPath, await res.Body.transformToByteArray());
    },
    async getGeneration(loc) {
      const res = await client.send(
        new HeadObjectCommand({ Bucket: loc.bucket, Key: loc.object }),
      );
      return res.ETag ?? "";
    },
  };
}
