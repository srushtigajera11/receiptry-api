import path from "node:path";
import { LocalStorageAdapter } from "./local-storage.ts";
import type { StorageAdapter } from "./storage.ts";

export type { StorageAdapter } from "./storage.ts";

// The single storage instance the app uses. UPLOAD_DIR is optional; relative
// values are resolved from the receiptry-api folder.
const apiRoot = path.resolve(import.meta.dirname, "../..");
const uploadDir = path.resolve(apiRoot, process.env.UPLOAD_DIR ?? "uploads");

export const storage: StorageAdapter = new LocalStorageAdapter(uploadDir);
