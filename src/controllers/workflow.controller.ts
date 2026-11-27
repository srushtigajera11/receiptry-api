// Exception handling on a document: approving (optionally with an exception),
// disputes with the supplier, duplicates, archive / restore, reopen, delete.
//
// Every action runs in one transaction, re-reads the document's status and
// writes with a status guard, so two reviewers clicking at once can't both
// win. Every action writes an audit event: the history is the record.

import type { Request, Response, NextFunction } from "express";
import { AuditEventType, DisputeResolution, DocumentStatus, ReviewStatus, type Prisma } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { validateExpense } from "../lib/validation.ts";
import {
  blockingErrors,
  deleteBlocker,
  isValidEmail,
  MAX_MESSAGE_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_SUBJECT_LENGTH,
  OVERRIDABLE_ERRORS,
  restoreTarget,
} from "../lib/disputes.ts";

type Tx = Prisma.TransactionClient;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown inside a transaction to roll it back and answer with this error. */
export class WorkflowError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const notFound = () => new WorkflowError(404, "DOCUMENT_NOT_FOUND", "Document not found.");

/** Runs a handler and turns WorkflowErrors into JSON error responses. */
function handle(work: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!UUID_PATTERN.test(String(req.params.id))) throw notFound();
      await work(req, res);
    } catch (error) {
      if (error instanceof WorkflowError) {
        return res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
      }
      next(error);
    }
  };
}

function body(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
}

/** Optional trimmed text; throws a 400 when too long or not text. */
function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new WorkflowError(400, "INVALID_BODY", `${label} must be text.`);
  const text = value.trim();
  if (text.length > max) throw new WorkflowError(400, "INVALID_BODY", `${label} must be at most ${max} characters.`);
  return text || null;
}

function requiredText(value: unknown, label: string, max: number): string {
  const text = optionalText(value, label, max);
  if (!text) throw new WorkflowError(400, "REASON_REQUIRED", `${label} is required.`);
  return text;
}

async function audit(
  tx: Tx,
  data: { organizationId: string; documentId: string; actorUserId: string; eventType: AuditEventType; before?: object | null; after?: object | null },
) {
  await tx.auditEvent.create({
    data: {
      organizationId: data.organizationId,
      documentId: data.documentId,
      actorUserId: data.actorUserId,
      eventType: data.eventType,
      ...(data.before ? { before: data.before as Prisma.InputJsonValue } : {}),
      ...(data.after ? { after: data.after as Prisma.InputJsonValue } : {}),
    },
  });
}

/** Moves the document and its expense record together, guarded by their current statuses. */
async function moveTo(
  tx: Tx,
  doc: { id: string; organizationId: string; status: DocumentStatus; reviewStatus: ReviewStatus | null },
  next: { status: DocumentStatus; reviewStatus?: ReviewStatus | null; expenseData?: Prisma.ExpenseRecordUncheckedUpdateManyInput },
) {
  const moved = await tx.document.updateMany({
    where: { id: doc.id, organizationId: doc.organizationId, status: doc.status },
    data: { status: next.status },
  });
  if (moved.count !== 1) throw new WorkflowError(409, "DOCUMENT_CHANGED", "This document changed in the meantime. Refresh and try again.");
  if (doc.reviewStatus && (next.reviewStatus || next.expenseData)) {
    const updated = await tx.expenseRecord.updateMany({
      where: { documentId: doc.id, organizationId: doc.organizationId, reviewStatus: doc.reviewStatus },
      data: { ...(next.reviewStatus ? { reviewStatus: next.reviewStatus } : {}), ...next.expenseData },
    });
    if (updated.count !== 1) throw new WorkflowError(409, "DOCUMENT_CHANGED", "This document changed in the meantime. Refresh and try again.");
  }
}

async function loadDocument(tx: Tx, id: string, organizationId: string) {
  const document = await tx.document.findFirst({
    where: { id, organizationId },
    select: { id: true, organizationId: true, status: true, originalFilename: true, storageKey: true, expense: true },
  });
  if (!document) throw notFound();
  return { ...document, reviewStatus: document.expense?.reviewStatus ?? null };
}

// ---------------------------------------------------------------------------
// Approve (optionally with an exception)
// ---------------------------------------------------------------------------

/**
 * Approves inside a transaction. With an `exceptionNote`, errors in
 * OVERRIDABLE_ERRORS (a total that doesn't add up) no longer block: the
 * printed values are kept and the reason is stored and audited.
 */
export async function approveInTransaction(
  tx: Tx,
  input: { documentId: string; organizationId: string; actorUserId: string; exceptionNote: string | null; from: DocumentStatus },
) {
  const doc = await loadDocument(tx, input.documentId, input.organizationId);
  if (!doc.expense) throw notFound();
  const expectedReview = input.from === DocumentStatus.disputed ? ReviewStatus.disputed : ReviewStatus.needs_review;
  if (doc.status !== input.from || doc.expense.reviewStatus !== expectedReview) {
    throw new WorkflowError(409, "EXPENSE_NOT_APPROVABLE", "Only documents awaiting review can be approved.");
  }

  const issues = validateExpense(doc.expense);
  const blocking = blockingErrors(issues, { withException: input.exceptionNote !== null });
  if (blocking.length > 0) {
    const overridable = blocking.every((issue) => OVERRIDABLE_ERRORS.has(issue.code));
    throw new WorkflowError(
      422,
      "EXPENSE_VALIDATION_FAILED",
      overridable
        ? "This invoice has an error. Fix it, raise it with the supplier, or approve with an exception and a reason."
        : "Fix all validation errors before approving this expense.",
      { issues },
    );
  }
  const overridden = issues.filter((issue) => issue.severity === "error").map((issue) => issue.code);

  const approvedAt = new Date();
  await moveTo(tx, doc, {
    status: DocumentStatus.approved,
    reviewStatus: ReviewStatus.approved,
    expenseData: { approvedByUserId: input.actorUserId, approvedAt, approvalNote: input.exceptionNote },
  });
  await audit(tx, {
    organizationId: input.organizationId,
    documentId: input.documentId,
    actorUserId: input.actorUserId,
    eventType: AuditEventType.approved,
    before: { documentStatus: doc.status, reviewStatus: doc.expense.reviewStatus },
    after: {
      documentStatus: DocumentStatus.approved,
      reviewStatus: ReviewStatus.approved,
      approvedByUserId: input.actorUserId,
      approvedAt: approvedAt.toISOString(),
      ...(input.exceptionNote ? { exceptionNote: input.exceptionNote, overriddenIssues: overridden } : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// Disputes
// ---------------------------------------------------------------------------

// POST /api/documents/:id/disputes { subject, message, supplierEmail? }
// Records that the problem was raised with the supplier; the invoice waits
// (status "disputed") until the supplier answers. The email itself is sent
// from the reviewer's own mail app, so it comes from the business's address.
export const raiseDispute = handle(async (req, res) => {
  const input = body(req);
  const subject = requiredText(input.subject, "Subject", MAX_SUBJECT_LENGTH);
  const message = requiredText(input.message, "Message", MAX_MESSAGE_LENGTH);
  const supplierEmail = optionalText(input.supplierEmail, "Supplier email", 320)?.toLowerCase() ?? null;
  if (supplierEmail && !isValidEmail(supplierEmail)) throw new WorkflowError(400, "INVALID_EMAIL", "Enter a valid supplier email address.");

  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  const actorUserId = req.user!.id;

  const dispute = await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    if (!doc.expense || doc.status !== DocumentStatus.needs_review || doc.expense.reviewStatus !== ReviewStatus.needs_review) {
      throw new WorkflowError(409, "NOT_DISPUTABLE", "Only invoices awaiting review can be raised with the supplier.");
    }
    await moveTo(tx, doc, { status: DocumentStatus.disputed, reviewStatus: ReviewStatus.disputed });
    const created = await tx.dispute.create({
      data: {
        organizationId,
        documentId: id,
        raisedByUserId: actorUserId,
        supplierName: doc.expense.supplierName,
        supplierEmail,
        subject,
        message,
      },
      select: { id: true, raisedAt: true },
    });
    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId,
      eventType: AuditEventType.dispute_raised,
      before: { documentStatus: doc.status },
      after: { documentStatus: DocumentStatus.disputed, disputeId: created.id, supplierEmail, subject, message },
    });
    return created;
  });
  res.status(201).json({ dispute, status: DocumentStatus.disputed });
});

const RESOLUTIONS = Object.values(DisputeResolution);

// POST /api/documents/:id/disputes/resolve { resolution, note?, correctionDocumentId? }
//   revised_invoice  the supplier's revised invoice replaces this one (closed, linked)
//   credit_note      the supplier's credit note adjusts this one (approved as printed, linked)
//   accepted         approved as printed, with a reason
//   withdrawn        raised by mistake: back to review
export const resolveDispute = handle(async (req, res) => {
  const input = body(req);
  const resolution = input.resolution as DisputeResolution;
  if (!RESOLUTIONS.includes(resolution)) {
    throw new WorkflowError(400, "INVALID_RESOLUTION", `resolution must be one of: ${RESOLUTIONS.join(", ")}`);
  }
  const needsCorrection = resolution === DisputeResolution.revised_invoice || resolution === DisputeResolution.credit_note;
  const note =
    resolution === DisputeResolution.accepted ? requiredText(input.note, "A reason", MAX_NOTE_LENGTH) : optionalText(input.note, "Note", MAX_NOTE_LENGTH);
  const correctionId = needsCorrection ? String(input.correctionDocumentId ?? "") : null;
  if (correctionId !== null && !UUID_PATTERN.test(correctionId)) {
    throw new WorkflowError(400, "CORRECTION_REQUIRED", "Choose the supplier's revised invoice or credit note (upload it first).");
  }

  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  const actorUserId = req.user!.id;

  const status = await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    if (doc.status !== DocumentStatus.disputed) throw new WorkflowError(409, "NO_OPEN_DISPUTE", "This invoice isn't waiting on the supplier.");
    const dispute = await tx.dispute.findFirst({ where: { documentId: id, organizationId, resolvedAt: null }, orderBy: { raisedAt: "desc" } });
    if (!dispute) throw new WorkflowError(409, "NO_OPEN_DISPUTE", "This invoice isn't waiting on the supplier.");

    // The correction must be another document of this organization, not yet used for another dispute
    let correction: { id: string; originalFilename: string } | null = null;
    if (correctionId) {
      if (correctionId === id) throw new WorkflowError(400, "INVALID_CORRECTION", "Choose a different document than the disputed invoice.");
      const found = await tx.document.findFirst({
        where: { id: correctionId, organizationId },
        select: { id: true, originalFilename: true, status: true },
      });
      if (!found) throw new WorkflowError(404, "CORRECTION_NOT_FOUND", "That document wasn't found.");
      if (found.status === DocumentStatus.archived || found.status === DocumentStatus.disputed) {
        throw new WorkflowError(409, "INVALID_CORRECTION", "That document is archived or disputed itself, so it can't be the correction.");
      }
      const used = await tx.dispute.findFirst({ where: { correctionDocumentId: found.id }, select: { id: true } });
      if (used) throw new WorkflowError(409, "INVALID_CORRECTION", "That document already resolved another dispute.");
      correction = found;
    }

    const closed = await tx.dispute.updateMany({
      where: { id: dispute.id, resolvedAt: null },
      data: { resolution, resolutionNote: note, resolvedByUserId: actorUserId, resolvedAt: new Date(), correctionDocumentId: correction?.id ?? null },
    });
    if (closed.count !== 1) throw new WorkflowError(409, "DOCUMENT_CHANGED", "This dispute changed in the meantime. Refresh and try again.");

    let nextStatus: DocumentStatus;
    if (resolution === DisputeResolution.withdrawn) {
      await moveTo(tx, doc, { status: DocumentStatus.needs_review, reviewStatus: ReviewStatus.needs_review });
      nextStatus = DocumentStatus.needs_review;
    } else if (resolution === DisputeResolution.revised_invoice) {
      await moveTo(tx, doc, { status: DocumentStatus.archived, reviewStatus: ReviewStatus.archived });
      nextStatus = DocumentStatus.archived;
    } else {
      const exceptionNote =
        resolution === DisputeResolution.credit_note ? (note ?? `Adjusted by the supplier's credit note "${correction!.originalFilename}".`) : note!;
      await approveInTransaction(tx, { documentId: id, organizationId, actorUserId, exceptionNote, from: DocumentStatus.disputed });
      nextStatus = DocumentStatus.approved;
    }

    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId,
      eventType: AuditEventType.dispute_resolved,
      before: { documentStatus: doc.status },
      after: {
        documentStatus: nextStatus,
        disputeId: dispute.id,
        resolution,
        ...(note ? { note } : {}),
        ...(correction ? { correctionDocumentId: correction.id, correctionFilename: correction.originalFilename } : {}),
      },
    });
    // The correction's own history says what it corrected
    if (correction) {
      await audit(tx, {
        organizationId,
        documentId: correction.id,
        actorUserId,
        eventType: AuditEventType.dispute_resolved,
        after: { role: "correction", resolution, originalDocumentId: id, originalFilename: doc.originalFilename },
      });
    }
    return nextStatus;
  });
  res.json({ status });
});

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

// POST /api/documents/:id/duplicates/dismiss { documentIds: [...] }
// "Not a duplicate": hides the warning on both documents, and says who decided.
export const dismissDuplicates = handle(async (req, res) => {
  const raw = body(req).documentIds;
  const ids = Array.isArray(raw) ? [...new Set(raw.map(String))] : [];
  const id = String(req.params.id);
  if (ids.length === 0 || ids.length > 20 || ids.some((other) => !UUID_PATTERN.test(other) || other === id)) {
    throw new WorkflowError(400, "INVALID_BODY", "documentIds must list 1–20 other documents.");
  }
  const organizationId = req.organizationId!;
  const actorUserId = req.user!.id;

  await prisma.$transaction(async (tx) => {
    const doc = await tx.document.findFirst({ where: { id, organizationId }, select: { notDuplicateOf: true } });
    if (!doc) throw notFound();
    const others = await tx.document.findMany({
      where: { id: { in: ids }, organizationId },
      select: { id: true, originalFilename: true, notDuplicateOf: true },
    });
    if (others.length !== ids.length) throw new WorkflowError(404, "DOCUMENT_NOT_FOUND", "One of those documents wasn't found.");

    await tx.document.update({ where: { id }, data: { notDuplicateOf: [...new Set([...doc.notDuplicateOf, ...ids])] } });
    for (const other of others) {
      if (!other.notDuplicateOf.includes(id)) {
        await tx.document.update({ where: { id: other.id }, data: { notDuplicateOf: [...other.notDuplicateOf, id] } });
      }
    }
    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId,
      eventType: AuditEventType.duplicate_dismissed,
      after: { documents: others.map((o) => ({ id: o.id, filename: o.originalFilename })) },
    });
  });
  res.json({ dismissed: ids });
});

// ---------------------------------------------------------------------------
// Archive / restore / reopen / delete
// ---------------------------------------------------------------------------

// POST /api/documents/:id/archive { reason?: "duplicate", duplicateOfDocumentId? }
// Takes a document out of the workflow without deleting anything.
export const archiveDocument = handle(async (req, res) => {
  const input = body(req);
  const asDuplicate = input.reason === "duplicate";
  const duplicateOf = asDuplicate && typeof input.duplicateOfDocumentId === "string" ? input.duplicateOfDocumentId : null;
  if (duplicateOf !== null && !UUID_PATTERN.test(duplicateOf)) throw new WorkflowError(400, "INVALID_BODY", "duplicateOfDocumentId is invalid.");

  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    if (doc.status === DocumentStatus.archived) throw new WorkflowError(409, "ALREADY_ARCHIVED", "This document is already archived.");
    if (doc.status === DocumentStatus.processing) {
      throw new WorkflowError(409, "DOCUMENT_PROCESSING", "Wait for processing to finish before archiving this document.");
    }
    if (doc.status === DocumentStatus.disputed) {
      throw new WorkflowError(409, "DOCUMENT_DISPUTED", "This invoice is waiting on the supplier. Resolve or withdraw the dispute first.");
    }
    let original: { id: string; originalFilename: string } | null = null;
    if (duplicateOf) {
      original = await tx.document.findFirst({ where: { id: duplicateOf, organizationId }, select: { id: true, originalFilename: true } });
      if (!original || original.id === id) throw new WorkflowError(404, "DOCUMENT_NOT_FOUND", "The original document wasn't found.");
    }
    await moveTo(tx, doc, { status: DocumentStatus.archived, ...(doc.expense ? { reviewStatus: ReviewStatus.archived } : {}) });
    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId: req.user!.id,
      eventType: AuditEventType.archived,
      before: { documentStatus: doc.status, reviewStatus: doc.reviewStatus },
      after: {
        documentStatus: DocumentStatus.archived,
        reviewStatus: doc.expense ? ReviewStatus.archived : null,
        ...(asDuplicate ? { reason: "duplicate" } : {}),
        ...(original ? { duplicateOfDocumentId: original.id, duplicateOfFilename: original.originalFilename } : {}),
      },
    });
  });
  res.json({ status: DocumentStatus.archived });
});

// POST /api/documents/:id/restore — undo an archive: back to the status it had
export const restoreDocument = handle(async (req, res) => {
  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  const status = await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    if (doc.status !== DocumentStatus.archived) throw new WorkflowError(409, "NOT_ARCHIVED", "Only archived documents can be restored.");

    const lastArchive = await tx.auditEvent.findFirst({
      where: { documentId: id, organizationId, eventType: AuditEventType.archived },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { before: true },
    });
    const replaced = await tx.dispute.findFirst({ where: { documentId: id, resolution: DisputeResolution.revised_invoice }, select: { id: true } });
    const target = restoreTarget(lastArchive?.before as { documentStatus: unknown; reviewStatus: unknown } | null, replaced !== null);
    if (!target) {
      throw new WorkflowError(409, "REPLACED", "This invoice was replaced by the supplier's revised invoice, so restoring it would count the purchase twice.");
    }
    await moveTo(tx, doc, {
      status: target.documentStatus as DocumentStatus,
      ...(doc.expense ? { reviewStatus: (target.reviewStatus ?? "needs_review") as ReviewStatus } : {}),
    });
    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId: req.user!.id,
      eventType: AuditEventType.restored,
      before: { documentStatus: DocumentStatus.archived },
      after: { documentStatus: target.documentStatus },
    });
    return target.documentStatus;
  });
  res.json({ status });
});

// POST /api/documents/:id/reopen { reason } — owners only: an approved invoice
// back to review (e.g. approved by mistake). The approval stays in the history.
export const reopenDocument = handle(async (req, res) => {
  if (req.user!.role !== "owner") {
    throw new WorkflowError(403, "OWNER_ONLY", "Only an owner can reopen an approved invoice.");
  }
  const reason = requiredText(body(req).reason, "A reason", MAX_NOTE_LENGTH);
  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    if (doc.status !== DocumentStatus.approved || doc.expense?.reviewStatus !== ReviewStatus.approved) {
      throw new WorkflowError(409, "NOT_APPROVED", "Only approved invoices can be reopened.");
    }
    await moveTo(tx, doc, {
      status: DocumentStatus.needs_review,
      reviewStatus: ReviewStatus.needs_review,
      expenseData: { approvedAt: null, approvedByUserId: null, approvalNote: null },
    });
    await audit(tx, {
      organizationId,
      documentId: id,
      actorUserId: req.user!.id,
      eventType: AuditEventType.reopened,
      before: {
        documentStatus: DocumentStatus.approved,
        approvedAt: doc.expense.approvedAt?.toISOString() ?? null,
        approvedByUserId: doc.expense.approvedByUserId,
        ...(doc.expense.approvalNote ? { approvalNote: doc.expense.approvalNote } : {}),
      },
      after: { documentStatus: DocumentStatus.needs_review, reason },
    });
  });
  res.json({ status: DocumentStatus.needs_review });
});

// DELETE /api/documents/:id — permanently removes a document that never
// became a financial record (wrong file, test upload). Approved invoices and
// anything involved in a dispute can only be archived.
export const deleteDocument = handle(async (req, res) => {
  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  const storageKey = await prisma.$transaction(async (tx) => {
    const doc = await loadDocument(tx, id, organizationId);
    const [disputeCount, correctionCount, approvals] = await Promise.all([
      tx.dispute.count({ where: { documentId: id } }),
      tx.dispute.count({ where: { correctionDocumentId: id } }),
      tx.auditEvent.count({ where: { documentId: id, eventType: AuditEventType.approved } }),
    ]);
    const blocker = deleteBlocker({
      status: doc.status,
      approvedAt: doc.expense?.approvedAt ?? null,
      everApproved: approvals > 0,
      disputeCount,
      correctionCount,
    });
    if (blocker) throw new WorkflowError(409, "NOT_DELETABLE", blocker);

    const deleted = await tx.document.deleteMany({ where: { id, organizationId, status: doc.status } });
    if (deleted.count !== 1) throw new WorkflowError(409, "DOCUMENT_CHANGED", "This document changed in the meantime. Refresh and try again.");
    // Other documents that said "not a duplicate of this one" no longer need to
    await tx.$executeRaw`UPDATE documents SET not_duplicate_of = array_remove(not_duplicate_of, ${id}::uuid) WHERE organization_id = ${organizationId}::uuid AND ${id}::uuid = ANY(not_duplicate_of)`;
    return doc.storageKey;
  });
  // The record is gone; remove the file too (best effort: an orphaned file is harmless and private)
  await storage.delete(storageKey).catch((error) => console.warn(`⚠️  Could not delete file for document ${id}:`, error?.message));
  console.log(`🗑️  Document ${id} deleted by user ${req.user!.id}`);
  res.status(204).end();
});
