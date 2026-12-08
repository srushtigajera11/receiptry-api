import type { Request, Response, NextFunction } from "express";
import { randomUUID } from "node:crypto";
import prisma from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { detectFileType, sanitizeFilename } from "../lib/file-type.ts";
import { createUploadTicket, verifyUploadTicket } from "../lib/upload-token.ts";
import { registerDocument } from "../services/uploads.ts";
import { MAX_UPLOAD_BYTES } from "../middleware/upload.ts";

// Direct-to-storage uploads (production, object storage):
//   1. POST /api/documents/uploads           → signed PUT URL + upload ticket
//   2. browser PUTs the file straight to storage   (never through Vercel / the API)
//   3. POST /api/documents/uploads/complete  → API reads the object back, checks
//      the real bytes, hashes it and creates the Document (same rules as multipart)
// With local disk storage step 1 answers 501 and the frontend falls back to
// the multipart upload (POST /api/documents).

const DECLARED_TYPES: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
};
const UPLOAD_URL_TTL_SECONDS = 10 * 60;
const TICKET_TTL_MS = 30 * 60 * 1000;

const badRequest = (res: Response, code: string, message: string, status = 400) =>
  res.status(status).json({ error: { code, message } });

// POST /api/documents/uploads  { filename, contentType, sizeBytes }
export async function createUploadSession(req: Request, res: Response, next: NextFunction) {
  try {
    if (!storage.createUploadUrl) {
      return badRequest(res, "DIRECT_UPLOAD_UNAVAILABLE", "Direct uploads aren't enabled; use multipart upload.", 501);
    }

    const { filename, contentType, sizeBytes } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof filename !== "string" || !filename.trim() || filename.length > 500) {
      return badRequest(res, "INVALID_FILENAME", "A file name is required.");
    }
    if (typeof contentType !== "string" || !(contentType in DECLARED_TYPES)) {
      return badRequest(res, "UNSUPPORTED_FILE_TYPE", "Only PDF, JPG and PNG files are supported.", 415);
    }
    if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes <= 0) {
      return badRequest(res, "FILE_REQUIRED", "The file is empty.");
    }
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      return badRequest(res, "FILE_TOO_LARGE", "Files can be at most 10 MB.", 413);
    }

    const organizationId = req.organizationId!;
    const documentId = randomUUID();
    // Opaque key: nothing from the user's filename ends up in the storage path
    const storageKey = `${organizationId}/${documentId}${DECLARED_TYPES[contentType]}`;

    const upload = await storage.createUploadUrl(storageKey, {
      contentType,
      contentLength: sizeBytes,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    });
    const ticket = createUploadTicket({
      documentId,
      storageKey,
      organizationId,
      userId: req.user!.id,
      filename,
      contentType,
      sizeBytes,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });

    return res.status(201).json({ uploadUrl: upload.url, headers: upload.headers, ticket });
  } catch (error) {
    next(error);
  }
}

// Reads at most `limit + 1` bytes so an oversized object can't fill memory.
async function readObject(key: string, limit: number): Promise<Buffer | "missing" | "too_large"> {
  const object = await storage.read(key);
  if (!object) return "missing";
  if (object.size > limit) {
    object.stream.destroy();
    return "too_large";
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of object.stream) {
    total += (chunk as Buffer).length;
    if (total > limit) {
      object.stream.destroy();
      return "too_large";
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

// POST /api/documents/uploads/complete  { ticket }
export async function completeUpload(req: Request, res: Response, next: NextFunction) {
  try {
    const ticket = verifyUploadTicket((req.body ?? {}).ticket);
    if (!ticket || ticket.organizationId !== req.organizationId || ticket.userId !== req.user!.id) {
      return badRequest(res, "INVALID_UPLOAD_TICKET", "This upload has expired or is invalid. Please upload the file again.");
    }

    // Idempotent: completing the same upload twice returns the existing document
    const existing = await prisma.document.findFirst({
      where: { id: ticket.documentId, organizationId: ticket.organizationId },
      select: { id: true, originalFilename: true, contentType: true, sizeBytes: true, status: true, createdAt: true },
    });
    if (existing) return res.status(200).json({ document: existing, duplicateOf: null, processingQueued: false });

    const data = await readObject(ticket.storageKey, MAX_UPLOAD_BYTES);
    if (data === "missing") {
      return badRequest(res, "UPLOAD_NOT_FOUND", "The file didn't reach storage. Please upload it again.");
    }
    if (data === "too_large") {
      await storage.delete(ticket.storageKey).catch(() => {});
      return badRequest(res, "FILE_TOO_LARGE", "Files can be at most 10 MB.", 413);
    }

    // Same rule as the multipart path: trust the bytes, not the declared type
    const fileType = detectFileType(data);
    if (!fileType || data.length === 0) {
      await storage.delete(ticket.storageKey).catch(() => {});
      return badRequest(res, "UNSUPPORTED_FILE_TYPE", "Only PDF, JPG and PNG files are supported.", 415);
    }

    try {
      const result = await registerDocument({
        documentId: ticket.documentId,
        organizationId: ticket.organizationId,
        userId: ticket.userId,
        storageKey: ticket.storageKey,
        data,
        originalFilename: sanitizeFilename(ticket.filename, fileType.extension),
        fileType,
      });
      return res.status(201).json(result);
    } catch (error) {
      // Don't leave an orphaned object behind if the database write failed
      await storage.delete(ticket.storageKey).catch(() => {});
      throw error;
    }
  } catch (error) {
    next(error);
  }
}
