import type { Request, Response, NextFunction } from "express";
import { once } from "node:events";
import { AuditEventType, DocumentStatus, ReviewStatus } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { buildDocumentWhere, FilterError, parseDocumentFilters, type DocumentFilters } from "../lib/document-filters.ts";
import { csvNumber, csvRow, csvText, UTF8_BOM } from "../lib/csv.ts";

// Stable column names (spec: "Export includes stable column names and a
// generated timestamp") — don't rename without versioning the export.
const COLUMNS = [
  "document_id",
  "original_filename",
  "supplier_name",
  "supplier_tax_id",
  "document_number",
  "issue_date",
  "currency",
  "subtotal",
  "tax",
  "total",
  "approved_at",
  "approved_by",
  "exported_at",
  // Added with disputes (appended, so existing columns keep their positions):
  // why an invoice was approved despite an error, and how documents relate
  "approval_note",
  "document_role", // invoice | revised_invoice | credit_note
  "related_document_id", // the disputed invoice a revised invoice / credit note corrects
] as const;

const BATCH_SIZE = 500;

function minorToDecimal(minor: number | null, currency: string | null): string | null {
  if (minor === null) return null;
  let digits = 2;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency: currency ?? "USD" }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  } catch {
    // unknown currency code → assume 2 decimals
  }
  return (minor / 10 ** digits).toFixed(digits);
}

// GET /api/exports/expenses.csv?search=&dateFrom=&dateTo=&minAmount=&maxAmount=
// Approved, non-archived expenses of the user's organization (FR-7), with the
// same filters as the document list. `status` is ignored: exports are always
// approved records. Streams in batches so large exports don't sit in memory.
export async function exportExpensesCsv(req: Request, res: Response, next: NextFunction) {
  let filters: DocumentFilters;
  try {
    filters = parseDocumentFilters(req.query as Record<string, unknown>);
  } catch (error) {
    if (error instanceof FilterError) {
      return res.status(400).json({ error: { code: error.code, message: error.message } });
    }
    return next(error);
  }

  const organizationId = req.organizationId!;
  const actorUserId = req.user!.id;
  const exportedAt = new Date();
  const where = {
    AND: [
      buildDocumentWhere(organizationId, filters, { includeStatus: false }),
      // approved and not archived (archiving also sets reviewStatus = archived)
      { status: DocumentStatus.approved, expense: { is: { reviewStatus: ReviewStatus.approved } } },
    ],
  };

  const stamp = exportedAt.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="receiptry-expenses-${stamp}.csv"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });

  // Write with backpressure: wait for the socket to drain when its buffer is full
  const write = async (chunk: string) => {
    if (!res.write(chunk)) await once(res, "drain");
  };

  try {
    await write(UTF8_BOM + csvRow([...COLUMNS]));

    let cursor: string | undefined;
    let rowCount = 0;
    for (;;) {
      if (res.destroyed) return; // client went away

      const batch = await prisma.document.findMany({
        where,
        orderBy: { id: "asc" }, // stable order for cursor paging
        take: BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          originalFilename: true,
          expense: {
            select: {
              supplierName: true,
              supplierTaxId: true,
              documentNumber: true,
              issueDate: true,
              currencyCode: true,
              subtotalMinor: true,
              taxMinor: true,
              totalMinor: true,
              approvedAt: true,
              approvedBy: { select: { email: true } },
              approvalNote: true,
            },
          },
          corrections: { select: { resolution: true, documentId: true }, take: 1 },
        },
      });
      if (batch.length === 0) break;

      let chunk = "";
      for (const doc of batch) {
        const e = doc.expense!;
        chunk += csvRow([
          csvText(doc.id),
          csvText(doc.originalFilename),
          csvText(e.supplierName),
          csvText(e.supplierTaxId),
          csvText(e.documentNumber),
          csvText(e.issueDate ? e.issueDate.toISOString().slice(0, 10) : null),
          csvText(e.currencyCode),
          csvNumber(minorToDecimal(e.subtotalMinor, e.currencyCode)),
          csvNumber(minorToDecimal(e.taxMinor, e.currencyCode)),
          csvNumber(minorToDecimal(e.totalMinor, e.currencyCode)),
          csvText(e.approvedAt ? e.approvedAt.toISOString() : null),
          csvText(e.approvedBy?.email ?? null),
          csvText(exportedAt.toISOString()),
          csvText(e.approvalNote),
          csvText(doc.corrections[0]?.resolution === "credit_note" ? "credit_note" : doc.corrections[0] ? "revised_invoice" : "invoice"),
          csvText(doc.corrections[0]?.documentId ?? null),
        ]);
      }
      await write(chunk);

      // Audit trail (FR-6): one "exported" event per exported document
      await prisma.auditEvent.createMany({
        data: batch.map((doc) => ({
          organizationId,
          documentId: doc.id,
          actorUserId,
          eventType: AuditEventType.exported,
          after: { exportedAt: exportedAt.toISOString(), format: "csv" },
        })),
      });

      rowCount += batch.length;
      cursor = batch[batch.length - 1]!.id;
      if (batch.length < BATCH_SIZE) break;
    }

    res.end();
    console.log(`📤 CSV export: ${rowCount} approved expenses`);
  } catch (error) {
    // Headers (and maybe rows) are already sent — the only safe thing is to abort
    if (res.headersSent) {
      console.error("CSV export failed mid-stream:", (error as Error).message);
      res.destroy(error as Error);
      return;
    }
    next(error);
  }
}
