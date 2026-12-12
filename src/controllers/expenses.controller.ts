// Editing and approving an expense record: PATCH /api/documents/:id/record
// and POST /api/documents/:id/approve. Every change is audited.

import type { Request, Response, NextFunction } from "express";
import { AuditEventType, DocumentStatus, type Prisma } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { validateExpense } from "../lib/validation.ts";
import { MAX_NOTE_LENGTH } from "../lib/disputes.ts";
import { EXPENSE_DETAIL_SELECT } from "../lib/expense-detail.ts";
import { EDITABLE_EXPENSE_FIELDS, parseNullableDate, parseNullableMinor, parseNullableText } from "../lib/expense-input.ts";
import { approveInTransaction, WorkflowError } from "./workflow.controller.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PATCH /api/documents/:id/record
export async function updateExpenseRecord(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const id = String(req.params.id);

    if (!UUID_PATTERN.test(id)) {
      return res.status(404).json({
        error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." },
      });
    }

    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({
        error: { code: "INVALID_BODY", message: "A JSON object is required." },
      });
    }

    const input = req.body as Record<string, unknown>;
    const allowed = new Set<string>(EDITABLE_EXPENSE_FIELDS);

    // Reject unknown fields rather than silently accepting them.
    if (Object.keys(input).some((key) => !allowed.has(key))) {
      return res.status(400).json({
        error: {
          code: "INVALID_FIELDS",
          message: "The request contains unsupported fields.",
        },
      });
    }

    // This endpoint updates the complete editable form.
    if (EDITABLE_EXPENSE_FIELDS.some((key) => !(key in input))) {
      return res.status(400).json({
        error: {
          code: "MISSING_FIELDS",
          message: "All editable expense fields must be supplied.",
        },
      });
    }

    let data: {
      supplierName: string | null;
      supplierTaxId: string | null;
      documentNumber: string | null;
      issueDate: Date | null;
      currencyCode: string | null;
      subtotalMinor: number | null;
      taxMinor: number | null;
      totalMinor: number | null;
    };

    try {
      data = {
        supplierName: parseNullableText(input.supplierName, "Supplier", 255),
        supplierTaxId: parseNullableText(input.supplierTaxId, "GSTIN / tax ID", 50)?.replace(/\s+/g, "").toUpperCase() ?? null,
        documentNumber: parseNullableText(input.documentNumber, "Document number", 100),
        issueDate: parseNullableDate(input.issueDate),
        currencyCode: parseNullableText(input.currencyCode, "Currency", 3)?.toUpperCase() ?? null,
        subtotalMinor: parseNullableMinor(input.subtotalMinor, "Subtotal"),
        taxMinor: parseNullableMinor(input.taxMinor, "Tax"),
        totalMinor: parseNullableMinor(input.totalMinor, "Total"),
      };
    } catch (error) {
      return res.status(400).json({
        error: {
          code: "INVALID_EXPENSE_FIELDS",
          message: error instanceof Error ? error.message : "Invalid expense fields.",
        },
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const document = await tx.document.findFirst({
        where: { id, organizationId: req.organizationId! },
        select: {
          id: true,
          expense: true,
        },
      });

      if (!document || !document.expense) {
        return { kind: "NOT_FOUND" as const };
      }

      const current = document.expense;

      if (current.reviewStatus !== "needs_review") {
        return { kind: "LOCKED" as const };
      }

      const before: Record<string, string | number | null> = {};
      const after: Record<string, string | number | null> = {};

      for (const key of EDITABLE_EXPENSE_FIELDS) {
        const oldValue = current[key];
        const newValue = data[key];

        const oldComparable =
          oldValue instanceof Date
            ? oldValue.toISOString().slice(0, 10)
            : oldValue;

        const newComparable =
          newValue instanceof Date
            ? newValue.toISOString().slice(0, 10)
            : newValue;

        if (oldComparable !== newComparable) {
          before[key] = oldComparable as string | number | null;
          after[key] = newComparable as string | number | null;
        }
      }

      const changed = Object.keys(after).length > 0;

      // Return only the client-visible fields (never extractionPayload)
      // A value the reviewer typed is no longer a machine guess: drop its
      // extraction confidence so the "read with low confidence" warning clears
      const scores = current.confidenceByField;
      const confidenceUpdate =
        scores && typeof scores === "object" && !Array.isArray(scores)
          ? {
              confidenceByField: Object.fromEntries(
                Object.entries(scores as Record<string, number>).filter(([key]) => !(key in after)),
              ),
            }
          : {};

      const updated = changed
        ? await tx.expenseRecord.update({
            where: { documentId: id },
            data: { ...data, ...confidenceUpdate },
            select: EXPENSE_DETAIL_SELECT,
          })
        : await tx.expenseRecord.findUniqueOrThrow({
            where: { documentId: id },
            select: EXPENSE_DETAIL_SELECT,
          });

      if (changed) {
        await tx.auditEvent.create({
          data: {
            organizationId: req.organizationId!,
            documentId: id,
            actorUserId: req.user!.id,
            eventType: AuditEventType.field_edited,
            before: before as Prisma.InputJsonValue,
            after: after as Prisma.InputJsonValue,
          },
        });
      }

      return { kind: "OK" as const, expense: updated };
    });

    if (result.kind === "NOT_FOUND") {
      return res.status(404).json({
        error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." },
      });
    }

    if (result.kind === "LOCKED") {
      return res.status(409).json({
        error: {
          code: "EXPENSE_NOT_EDITABLE",
          message: "Only expenses awaiting review can be edited.",
        },
      });
    }

    return res.json({
      expense: result.expense,
      issues: validateExpense(result.expense),
    });
  } catch (error) {
    next(error);
  }
}

// POST /api/documents/:id/approve { exceptionReason? }
// With exceptionReason, an invoice whose only errors are overridable (the
// supplier's total doesn't add up) is approved as printed, and the reason is
// stored and audited. Missing fields still block.
export async function approveExpenseRecord(req: Request, res: Response, next: NextFunction) {
  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  try {
    if (!UUID_PATTERN.test(id)) throw new WorkflowError(404, "DOCUMENT_NOT_FOUND", "Document not found.");
    const raw = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>).exceptionReason : undefined;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      throw new WorkflowError(400, "INVALID_BODY", "exceptionReason must be text.");
    }
    const exceptionNote = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    if (exceptionNote && exceptionNote.length > MAX_NOTE_LENGTH) {
      throw new WorkflowError(400, "INVALID_BODY", `The reason must be at most ${MAX_NOTE_LENGTH} characters.`);
    }

    const expense = await prisma.$transaction(async (tx) => {
      await approveInTransaction(tx, { documentId: id, organizationId, actorUserId: req.user!.id, exceptionNote, from: DocumentStatus.needs_review });
      return tx.expenseRecord.findUniqueOrThrow({ where: { documentId: id }, select: EXPENSE_DETAIL_SELECT });
    });
    return res.json({ expense, status: DocumentStatus.approved });
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
    }
    next(error);
  }
}
