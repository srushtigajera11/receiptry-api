// =============================================================================
// Extraction worker — runs in its own process (src/worker.ts, npm run worker)
// or inside the API (the default; RUN_WORKER_IN_API=false turns that off)
// =============================================================================
// Picks up jobs from the extraction queue, reads the original file, runs the
// extractor and saves a proposed ExpenseRecord for human review.
//
// Every write is guarded by the document's status, so a job that runs twice
// (BullMQ retry, stalled job, duplicate enqueue) never creates a second
// expense record or a second audit event (spec FR-2).
// =============================================================================

import { Worker, UnrecoverableError, type Job } from "bullmq";
import { AuditEventType, DocumentStatus, ReviewStatus } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { redisConnection } from "../lib/redis.ts";
import { storage } from "../storage/index.ts";
import { extractor, extractorName, ExtractionError } from "../extraction/index.ts";
import { EXTRACTION_QUEUE_NAME, type ExtractionJobData } from "../queues/extraction.queue.ts";
import { findSupplierHistory, MEMORY_CONFIDENCE, planFills, type MemoryFill } from "../services/supplier-memory.ts";

async function processExtraction(job: Job<ExtractionJobData>) {
  const { documentId, organizationId } = job.data;
  const startedAt = Date.now();

  const document = await prisma.document.findFirst({
    where: { id: documentId, organizationId },
    select: { status: true, storageKey: true, contentType: true, originalFilename: true },
  });

  // Deleted, or already finished by an earlier run of this job → nothing to do
  if (!document || document.status !== DocumentStatus.processing) {
    return { skipped: true, status: document?.status ?? "missing" };
  }

  await prisma.document.update({
    where: { id: documentId },
    data: { attemptCount: { increment: 1 } },
  });

  try {
    const object = await storage.read(document.storageKey);
    if (!object) throw new ExtractionError("FILE_NOT_FOUND", { retryable: false });

    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) chunks.push(chunk as Buffer);

    const extracted = await extractor.extract({
      data: Buffer.concat(chunks),
      contentType: document.contentType,
      originalFilename: document.originalFilename,
    });

    // Supplier memory: correct/fill fields from this organization's approved
    // invoices from the same supplier. Best effort: never fails the job.
    let memory: { supplier: string; matchedBy: string; invoiceCount: number; filled: MemoryFill[] } | null = null;
    try {
      const profile = await findSupplierHistory(
        organizationId,
        { supplierTaxId: extracted.supplierTaxId, supplierName: extracted.supplierName },
        documentId,
      );
      if (profile) {
        const filled = planFills(extracted, extracted.confidenceByField, profile);
        for (const fill of filled) {
          extracted[fill.field] = fill.value;
          extracted.confidenceByField[fill.field] = Math.max(extracted.confidenceByField[fill.field] ?? 0, MEMORY_CONFIDENCE);
        }
        memory = { supplier: profile.name, matchedBy: profile.matchedBy, invoiceCount: profile.invoiceCount, filled };
        extracted.extractionPayload.memory = memory;
      }
    } catch (error) {
      console.warn(`⚠️  ${document.originalFilename}: supplier memory skipped (${error instanceof Error ? error.message : error})`);
    }

    const saved = await prisma.$transaction(async (tx) => {
      // Claim the transition first; if another run already finished, stop here
      const claimed = await tx.document.updateMany({
        where: { id: documentId, status: DocumentStatus.processing },
        data: { status: DocumentStatus.needs_review, failureCode: null },
      });
      if (claimed.count === 0) return false;

      const fields = {
        supplierName: extracted.supplierName,
        supplierTaxId: extracted.supplierTaxId,
        documentNumber: extracted.documentNumber,
        issueDate: extracted.issueDate ? new Date(`${extracted.issueDate}T00:00:00Z`) : null,
        currencyCode: extracted.currencyCode,
        subtotalMinor: extracted.subtotalMinor,
        taxMinor: extracted.taxMinor,
        totalMinor: extracted.totalMinor,
        extractionPayload: extracted.extractionPayload as object,
        confidenceByField: extracted.confidenceByField,
        reviewStatus: ReviewStatus.needs_review,
      };

      // One record per document (unique documentId) — upsert, never a duplicate
      await tx.expenseRecord.upsert({
        where: { documentId },
        create: { organizationId, documentId, ...fields },
        update: fields,
      });

      await tx.auditEvent.create({
        data: {
          organizationId,
          documentId,
          eventType: AuditEventType.extraction_completed,
          after: {
            durationMs: Date.now() - startedAt,
            attempt: job.attemptsMade + 1,
            provider: extractorName,
            // How it was read and how much was found — shown on the document's timeline
            source: extracted.extractionPayload.source ?? null,
            fieldsFound: extracted.extractionPayload.fieldsFound ?? null,
            fieldsTotal: extracted.extractionPayload.fieldsTotal ?? null,
            averageConfidence: extracted.extractionPayload.averageLineConfidence ?? null,
            // Recognised supplier and which fields its approved history filled
            ...(memory
              ? { memory: { supplier: memory.supplier, invoiceCount: memory.invoiceCount, filledFields: memory.filled.map((f) => f.field) } }
              : {}),
          },
        },
      });
      return true;
    });

    console.log(`✅ ${document.originalFilename}: needs_review (${Date.now() - startedAt} ms)`);
    return { skipped: !saved };
  } catch (error) {
    const code = error instanceof ExtractionError ? error.code : "EXTRACTION_ERROR";
    const retryable = !(error instanceof ExtractionError) || error.retryable;
    const isLastAttempt = !retryable || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    // Log the code only — never document contents or raw provider errors
    console.warn(`⚠️  ${document.originalFilename}: ${code} (attempt ${job.attemptsMade + 1}${isLastAttempt ? ", giving up" : ", will retry"})`);
    if (!(error instanceof ExtractionError)) console.error(error);

    if (isLastAttempt) {
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.document.updateMany({
          where: { id: documentId, status: DocumentStatus.processing },
          data: { status: DocumentStatus.failed, failureCode: code },
        });
        if (claimed.count === 0) return;
        await tx.auditEvent.create({
          data: {
            organizationId,
            documentId,
            eventType: AuditEventType.extraction_failed,
            after: { failureCode: code, attempt: job.attemptsMade + 1 },
          },
        });
      });
      // Stop BullMQ from scheduling further attempts
      throw new UnrecoverableError(code);
    }

    throw error; // BullMQ retries with exponential backoff
  }
}

// Starts consuming the extraction queue. Returns the BullMQ worker so the
// caller can close it on shutdown (it finishes the current job first).
export function startExtractionWorker() {
  const worker = new Worker<ExtractionJobData>(EXTRACTION_QUEUE_NAME, processExtraction, {
    connection: redisConnection,
    concurrency: 2,
    // Upstash's free tier counts every Redis command. These settings cut the
    // idle traffic (long-poll every 30 s, stalled check every 5 min) while a new
    // job is still picked up immediately.
    drainDelay: 30,
    stalledInterval: 5 * 60 * 1000,
  });

  worker.on("ready", () => console.log(`👷 Extraction worker listening on "${EXTRACTION_QUEUE_NAME}"`));
  worker.on("error", (error) => console.error("Worker error:", error.message));
  return worker;
}
