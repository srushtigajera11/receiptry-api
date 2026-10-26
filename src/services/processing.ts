import { AuditEventType, DocumentStatus } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { extractionQueue } from "../queues/extraction.queue.ts";

// Statuses from which (re)processing may start.
const STARTABLE: DocumentStatus[] = [DocumentStatus.uploaded, DocumentStatus.failed];
// A document "processing" for longer than this has lost its job (worker crash,
// Redis flushed, seeded data) and may be restarted by a retry.
const STALE_PROCESSING_MS = 10 * 60 * 1000;

export type ProcessingRequest =
  | { queued: true; status: "processing" }
  | { queued: false; reason: "ALREADY_PROCESSING" | "NOT_PROCESSABLE"; status: DocumentStatus }
  | { queued: false; reason: "NOT_FOUND" };

// Moves a document to `processing` and enqueues an extraction job.
//
// Idempotent (spec FR-2): the status switch is a conditional update, so two
// requests at the same time (double click, upload + retry) produce one job.
// The database — not BullMQ's job id — is what prevents duplicates; each job
// gets a fresh id so a retry is never swallowed by an old failed job.
export async function requestProcessing(params: {
  documentId: string;
  organizationId: string;
  actorUserId: string | null;
  isRetry: boolean;
}): Promise<ProcessingRequest> {
  const { documentId, organizationId, actorUserId, isRetry } = params;

  const current = await prisma.document.findFirst({
    where: { id: documentId, organizationId },
    select: { status: true },
  });
  if (!current) return { queued: false, reason: "NOT_FOUND" };

  const claimed = await prisma.document.updateMany({
    where: {
      id: documentId,
      organizationId,
      OR: [
        { status: { in: STARTABLE } },
        { status: DocumentStatus.processing, updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) } },
      ],
    },
    // updatedAt changes too, so a stale claim can't be taken twice
    data: { status: DocumentStatus.processing, failureCode: null },
  });

  if (claimed.count === 0) {
    const latest = await prisma.document.findFirst({ where: { id: documentId }, select: { status: true } });
    const status = latest?.status ?? current.status;
    return {
      queued: false,
      reason: status === DocumentStatus.processing ? "ALREADY_PROCESSING" : "NOT_PROCESSABLE",
      status,
    };
  }

  try {
    await extractionQueue.add(
      "extract",
      { documentId, organizationId },
      { jobId: `extract-${documentId}-${Date.now()}` },
    );
  } catch (error) {
    // Couldn't reach Redis: put the document back so it can be retried later
    await prisma.document.updateMany({
      where: { id: documentId, status: DocumentStatus.processing },
      data: { status: current.status },
    });
    throw error;
  }

  if (isRetry) {
    await prisma.auditEvent.create({
      data: {
        organizationId,
        documentId,
        actorUserId,
        eventType: AuditEventType.retry_requested,
        before: { status: current.status },
      },
    });
  }

  return { queued: true, status: "processing" };
}
