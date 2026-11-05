// Verifies the configured storage end to end: npm run storage:check
// With S3_* / R2 settings in .env it tests the real bucket, including the
// signed upload and download URLs the browser will use. Cleans up after itself.

import "../src/lib/load-env.ts";
import { randomUUID } from "node:crypto";
import { storage, storageKind } from "../src/storage/index.ts";

const key = `_storage-check/${randomUUID()}.txt`;
const body = Buffer.from(`receiptry storage check ${new Date().toISOString()}`);
let failed = false;

async function step(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    console.log(`✅ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    failed = true;
    console.log(`❌ ${name} — ${(error as Error).message}`);
  }
}

console.log(`Storage: ${storageKind === "s3" ? `S3-compatible (bucket "${process.env.S3_BUCKET}")` : "local disk"}\n`);

await step("save", async () => storage.save(key, body));
await step("exists", async () => {
  if (!(await storage.exists(key))) throw new Error("object not found after save");
});
await step("read", async () => {
  const object = await storage.read(key);
  if (!object) throw new Error("object not found");
  const chunks: Buffer[] = [];
  for await (const chunk of object.stream) chunks.push(chunk as Buffer);
  if (!Buffer.concat(chunks).equals(body)) throw new Error("content differs");
  return `${object.size} bytes`;
});

if (storage.createDownloadUrl) {
  await step("signed download URL", async () => {
    const url = await storage.createDownloadUrl!(key, {
      filename: "check.txt",
      contentType: "text/plain",
      disposition: "inline",
      expiresInSeconds: 60,
    });
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GET returned ${response.status}`);
    if ((await response.text()) !== body.toString()) throw new Error("content differs");
    return "browser can read via signed URL";
  });
}

if (storage.createUploadUrl) {
  const uploadKey = `_storage-check/${randomUUID()}.pdf`;
  const pdf = Buffer.from("%PDF-1.4\n% storage check\n%%EOF");
  await step("signed upload URL", async () => {
    const { url, headers } = await storage.createUploadUrl!(uploadKey, {
      contentType: "application/pdf",
      contentLength: pdf.length,
      expiresInSeconds: 60,
    });
    const response = await fetch(url, { method: "PUT", headers, body: pdf });
    if (!response.ok) throw new Error(`PUT returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
    if (!(await storage.exists(uploadKey))) throw new Error("uploaded object not found");
    return "browser-style PUT works (bucket CORS is checked separately by the browser)";
  });
  await step("signed upload rejects a different size", async () => {
    const { url, headers } = await storage.createUploadUrl!(`${uploadKey}.x`, {
      contentType: "application/pdf",
      contentLength: pdf.length,
      expiresInSeconds: 60,
    });
    const response = await fetch(url, { method: "PUT", headers, body: Buffer.concat([pdf, pdf]) });
    if (response.ok) throw new Error("storage accepted a file of a different size than signed");
    return `refused with ${response.status}`;
  });
  await storage.delete(uploadKey).catch(() => {});
  await storage.delete(`${uploadKey}.x`).catch(() => {});
}

await step("delete", async () => {
  await storage.delete(key);
  if (await storage.exists(key)) throw new Error("object still exists");
});

console.log(failed ? "\nStorage check FAILED" : "\nStorage check passed");
process.exit(failed ? 1 : 0);
