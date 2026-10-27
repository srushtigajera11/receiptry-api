import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { StorageAdapter } from "./storage.ts";

// Stores files on the local disk under `rootDir` (default: receiptry-api/uploads).
// Fine for development; production should use an object-storage adapter.
export class LocalStorageAdapter implements StorageAdapter {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  // Maps a storage key to a path inside root, refusing anything that would
  // escape it (e.g. "../../.env") even though keys are server-generated.
  private resolve(key: string) {
    const fullPath = path.resolve(this.root, key);
    if (!fullPath.startsWith(this.root + path.sep)) {
      throw new Error("Invalid storage key");
    }
    return fullPath;
  }

  async save(key: string, data: Buffer) {
    const fullPath = this.resolve(key);
    await fsp.mkdir(path.dirname(fullPath), { recursive: true });
    // "wx" fails instead of overwriting if the key somehow already exists
    await fsp.writeFile(fullPath, data, { flag: "wx" });
  }

  async read(key: string) {
    const fullPath = this.resolve(key);
    try {
      const stats = await fsp.stat(fullPath);
      if (!stats.isFile()) return null;
      return { stream: fs.createReadStream(fullPath), size: stats.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async exists(key: string) {
    try {
      return (await fsp.stat(this.resolve(key))).isFile();
    } catch {
      return false;
    }
  }

  async delete(key: string) {
    await fsp.rm(this.resolve(key), { force: true });
  }
}
