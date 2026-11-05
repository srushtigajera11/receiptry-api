import type { Readable } from "node:stream";

// Where uploaded files live. The app only ever talks to this interface, so a
// cloud adapter (S3, Neon object storage, …) can replace LocalStorageAdapter
// without touching routes or controllers.
export interface StorageAdapter {
  /** Saves the bytes under `key` (an opaque, server-generated path). */
  save(key: string, data: Buffer): Promise<void>;
  /** Opens a read stream, or returns null when the object doesn't exist. */
  read(key: string): Promise<{ stream: Readable; size: number } | null>;
  /** True if an object is stored under `key`. */
  exists(key: string): Promise<boolean>;
  /** Deletes the object; succeeds silently if it is already gone. */
  delete(key: string): Promise<void>;

  /**
   * Optional: a short-lived URL the browser can PUT the file to directly
   * (object storage only). Used so large uploads don't pass through the
   * frontend proxy. The browser must send exactly these headers.
   */
  createUploadUrl?(
    key: string,
    options: { contentType: string; contentLength: number; expiresInSeconds: number },
  ): Promise<{ url: string; headers: Record<string, string> }>;

  /**
   * Optional: a short-lived URL to read the file directly from storage
   * (spec §7: "short-lived signed URLs"). When missing, the API streams it.
   */
  createDownloadUrl?(
    key: string,
    options: { filename: string; contentType: string; disposition: "inline" | "attachment"; expiresInSeconds: number },
  ): Promise<string>;
}
