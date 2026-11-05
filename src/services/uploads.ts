import { createHash } from "node:crypto";
import { AuditEventType, DocumentStatus } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import type { AllowedFileType } from "../lib/file-type.ts";
import { requestProcessing } from "./processing.ts";

// Creates the Document + "uploaded" audit event for a file that is already in
// storage, then queues extraction. Shared by the multipart upload (local dev)
// and the direct-to-storage upload (production, R2).
export async function registerDocument(params: {
  documentId: string;
  organizationId: string;
  userId: string;
  storageKey: string;
  data: Buffer;
  originalFilename: string;
  fileType: AllowedFileType;
}) {
  const { documentId, organizationId, userId, storageKey, data, originalFilename, fileType } = params;
  const sha256 = createHash("sha256").update(data).digest("hex");

  // Same file uploaded before in this org? Still accepted — it's only a warning.
  const duplicate = await prisma.document.findFirst({
    where: { organizationId, sha256 },
    orderBy: { createdAt: "asc" },
    select: { id: true, originalFilename: true },
  });

  const [document] = await prisma.$transaction([
    prisma.document.create({
      data: {
        id: documentId,
        organizationId,
        uploadedByUserId: userId,
        storageKey,
        originalFilename,
        contentType: fileType.contentType,
        sizeBytes: data.length,
        sha256,
        status: DocumentStatus.uploaded,
      },
      select: { id: true, originalFilename: true, contentType: true, sizeBytes: true, status: true, createdAt: true },
    }),
    prisma.auditEvent.create({
      data: {
        organizationId,
        documentId,
        actorUserId: userId,
        eventType: AuditEventType.uploaded,
        after: {
          originalFilename,
          contentType: fileType.contentType,
          sizeBytes: data.length,
          duplicateOfDocumentId: duplicate?.id ?? null,
        },
      },
    }),
  ]);

  // Queue extraction. If Redis is down the upload still succeeds; the
  // document stays "uploaded" and can be processed later via /process.
  let processingQueued = false;
  try {
    const result = await requestProcessing({ documentId, organizationId, actorUserId: userId, isRetry: false });
    processingQueued = result.queued;
  } catch (queueError) {
    console.error("Could not queue extraction:", (queueError as Error).message);
  }

  return {
    document: processingQueued ? { ...document, status: DocumentStatus.processing } : document,
    duplicateOf: duplicate,
    processingQueued,
  };
}
