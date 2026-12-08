import path from "node:path";
import { LocalStorageAdapter } from "./local-storage.ts";
import { S3StorageAdapter } from "./s3-storage.ts";
import type { StorageAdapter } from "./storage.ts";

export type { StorageAdapter } from "./storage.ts";

// The single storage instance the app uses:
// - S3_BUCKET set   → S3-compatible object storage (Neon Object Storage in production)
// - otherwise       → local disk (development). UPLOAD_DIR is optional;
//                     relative values are resolved from the receiptry-api folder.
function createStorage(): StorageAdapter {
  const bucket = process.env.S3_BUCKET;
  if (bucket) {
    const accessKeyId = process.env.S3_ACCESS_KEY_ID;
    const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
      throw new Error("S3_BUCKET is set, but S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY are missing");
    }
    return new S3StorageAdapter({
      bucket,
      endpoint: process.env.S3_ENDPOINT || undefined,
      region: process.env.S3_REGION || "auto",
      accessKeyId,
      secretAccessKey,
    });
  }

  const apiRoot = path.resolve(import.meta.dirname, "../..");
  return new LocalStorageAdapter(path.resolve(apiRoot, process.env.UPLOAD_DIR ?? "uploads"));
}

export const storage: StorageAdapter = createStorage();
export const storageKind = process.env.S3_BUCKET ? "s3" : "local";
