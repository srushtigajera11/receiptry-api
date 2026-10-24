import path from "node:path";
import { LocalStorageAdapter } from "./local-storage.js";
import type { StorageAdapter } from "./storage.js";

export type { StorageAdapter } from "./storage.js";

// The single storage instance the app uses. UPLOAD_DIR is optional; relative
// values are resolved from the receiptry-api folder.
const apiRoot = path.resolve(import.meta.dirname, "../..");
const uploadDir = path.resolve(apiRoot, process.env.UPLOAD_DIR ?? "uploads");

export const storage: StorageAdapter = new LocalStorageAdapter(uploadDir);
