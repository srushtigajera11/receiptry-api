import type {Request,Response,NextFunction} from "express";
import { randomUUID } from "node:crypto";
import { AuditEventType, DocumentStatus, ReviewStatus, type Prisma } from "@prisma/client";
import  prisma  from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { detectFileType, sanitizeFilename } from "../lib/file-type.ts";
import { requestProcessing } from "../services/processing.ts";
import { registerDocument } from "../services/uploads.ts";
import { validateExpense, type ValidationIssue } from "../lib/validation.ts";
import { buildDocumentWhere, FilterError, parseDocumentFilters, type DocumentFilters } from "../lib/document-filters.ts";
import { renderPdfPage } from "../extraction/ocr/read-document.ts";
import { findSupplierHistory, unusualTaxRate } from "../services/supplier-memory.ts";

const DOCUMENT_STATUSES = Object.values(DocumentStatus);

// The expense fields clients may see — used by GET /:id and PATCH /:id/record
// so both return the same shape. extractionPayload, internal ids and the
// organization are deliberately left out (restricted, spec §10).
const EXPENSE_DETAIL_SELECT = {
    supplierName: true,
    supplierTaxId: true,
    documentNumber: true,
    issueDate: true,
    currencyCode: true,
    subtotalMinor: true,
    taxMinor: true,
    totalMinor: true,
    confidenceByField: true,
    reviewStatus: true,
    approvedAt: true,
    approvedBy: { select: { email: true } },
    updatedAt: true,
} satisfies Prisma.ExpenseRecordSelect;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Parses a positive whole number from a query value, falling back if invalid.
function parsePositiveInt(value: unknown, fallback: number) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// GET /api/documents?page=1&limit=10&status=needs_review
// Runs after requireAuth, so req.organizationId is always set.
export async function listDocuments(req:Request,res:Response,next:NextFunction){
    try{
        const page = parsePositiveInt(req.query.page, 1);
        const limit = Math.min(50, parsePositiveInt(req.query.limit, 10));

        // Search + filters (shared with the CSV export so both select the same records)
        let filters: DocumentFilters;
        try {
            filters = parseDocumentFilters(req.query as Record<string, unknown>);
        } catch (error) {
            if (error instanceof FilterError) {
                return res.status(400).json({ error: { code: error.code, message: error.message } });
            }
            throw error;
        }

        const organizationId = req.organizationId!;
        const where = buildDocumentWhere(organizationId, filters);
        // Tab counts use the same search/date/amount filters, but every status
        const whereAllStatuses = buildDocumentWhere(organizationId, filters, { includeStatus: false });

        const [documents, total, grouped] = await Promise.all([
            prisma.document.findMany({
                where,
                // id as a tie-breaker keeps pages stable when timestamps match
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                skip: (page - 1) * limit,
                take: limit,
                // Only what the list shows — no storage keys, hashes or raw extraction payloads
                select: {
                    id: true,
                    originalFilename: true,
                    contentType: true,
                    status: true,
                    failureCode: true,
                    createdAt: true,
                    expense: {
                        select: {
                            supplierName: true,
                            issueDate: true,
                            currencyCode: true,
                            totalMinor: true,
                        },
                    },
                },
            }),
            prisma.document.count({ where }),
            // Per-status totals for the filter tabs (same filters, every status)
            prisma.document.groupBy({
                by: ["status"],
                where: whereAllStatuses,
                _count: { _all: true },
            }),
        ]);

        const statusCounts = Object.fromEntries(
            DOCUMENT_STATUSES.map((s) => [s, grouped.find((g) => g.status === s)?._count._all ?? 0]),
        ) as Record<DocumentStatus, number>;

        res.json({
            data :documents,
            pagination :{
                page,
                limit,
                total,
                totalPages :Math.ceil(total / limit),
            },
            statusCounts,
        });
    }catch(error){
        next(error);
    }
}

// POST /api/documents  (multipart, field "file")
// Runs after requireAuth and uploadSingleFile.
export async function uploadDocument(req:Request,res:Response,next:NextFunction){
    const file = req.file;
    if (!file || file.size === 0) {
        return res.status(400).json({
            error: { code: "FILE_REQUIRED", message: "Choose a PDF, JPG or PNG file to upload." },
        });
    }

    // Check the real bytes — never trust the client's filename or MIME type alone
    const fileType = detectFileType(file.buffer);
    if (!fileType) {
        return res.status(415).json({
            error: { code: "UNSUPPORTED_FILE_TYPE", message: "Only PDF, JPG and PNG files are supported." },
        });
    }

    const organizationId = req.organizationId!;
    const documentId = randomUUID();
    // Opaque key: nothing from the user's filename ends up in the storage path
    const storageKey = `${organizationId}/${documentId}${fileType.extension}`;

    let saved = false;
    try {
        await storage.save(storageKey, file.buffer);
        saved = true;

        const result = await registerDocument({
            documentId,
            organizationId,
            userId: req.user!.id,
            storageKey,
            data: file.buffer,
            originalFilename: sanitizeFilename(file.originalname, fileType.extension),
            fileType,
        });
        return res.status(201).json(result);
    } catch (error) {
        // Don't leave an orphaned file behind if the database write failed
        if (saved) await storage.delete(storageKey).catch(() => {});
        return next(error);
    }
}

// POST /api/documents/:id/process — start or retry extraction (idempotent).
// 202 when queued (or already queued), 409 when the document is past extraction.
export async function processDocument(req:Request,res:Response,next:NextFunction){
    try {
        const id = String(req.params.id);
        if (!UUID_PATTERN.test(id)) {
            return res.status(404).json({ error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." } });
        }

        let result;
        try {
            result = await requestProcessing({
                documentId: id,
                organizationId: req.organizationId!,
                actorUserId: req.user!.id,
                isRetry: true,
            });
        } catch {
            return res.status(503).json({
                error: { code: "QUEUE_UNAVAILABLE", message: "Processing is temporarily unavailable. Please try again." },
            });
        }

        if (result.queued) {
            return res.status(202).json({ status: result.status, queued: true });
        }
        if (result.reason === "NOT_FOUND") {
            return res.status(404).json({ error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." } });
        }
        if (result.reason === "ALREADY_PROCESSING") {
            // Same outcome as a fresh request: the document is being processed
            return res.status(202).json({ status: result.status, queued: false });
        }
        return res.status(409).json({
            error: {
                code: "DOCUMENT_ALREADY_PROCESSED",
                message: `This document is already ${result.status.replace("_", " ")} and can't be processed again.`,
            },
        });
    } catch (error) {
        next(error);
    }
}

// GET /api/documents/:id/file  (?download=1 to save instead of view)
// Streams the original file, but only to members of the document's org.
export async function getDocumentFile(req:Request,res:Response,next:NextFunction){
    try {
        const id = String(req.params.id);
        const notFound = () => res.status(404).json({
            error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." },
        });

        if (!UUID_PATTERN.test(id)) return notFound();

        // Scoped by org: another org's document id behaves exactly like a missing one
        const document = await prisma.document.findFirst({
            where: { id, organizationId: req.organizationId! },
            select: { storageKey: true, contentType: true, originalFilename: true },
        });
        if (!document) return notFound();

        const disposition = req.query.download === "1" ? "attachment" : "inline";

        // Object storage (R2): redirect to a short-lived signed URL (spec §7) so
        // the bytes go straight from storage to the browser, not through the
        // API and the Vercel proxy. Only issued after the org check above.
        if (storage.createDownloadUrl) {
            if (!(await storage.exists(document.storageKey))) {
                return res.status(404).json({
                    error: { code: "FILE_NOT_FOUND", message: "The original file for this document is not available." },
                });
            }
            const url = await storage.createDownloadUrl(document.storageKey, {
                filename: document.originalFilename,
                contentType: document.contentType,
                disposition,
                expiresInSeconds: 5 * 60,
            });
            res.set("Cache-Control", "private, no-store");
            return res.redirect(302, url);
        }

        const object = await storage.read(document.storageKey);
        if (!object) {
            return res.status(404).json({
                error: { code: "FILE_NOT_FOUND", message: "The original file for this document is not available." },
            });
        }

        const asciiName = document.originalFilename.replace(/[^\x20-\x7e]/g, "_");
        res.set({
            "Content-Type": document.contentType,
            "Content-Length": String(object.size),
            "Content-Disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(document.originalFilename)}`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
        });

        object.stream.on("error", next);
        object.stream.pipe(res);
    } catch (error) {
        next(error);
    }
}

// GET /api/documents/:id/pages/:page — one page of a PDF as a PNG, for the
// review screen's source highlights. Same org check as /file; rendered on
// demand (a simple invoice page takes ~100–200 ms) and cached briefly.
export async function getDocumentPage(req: Request, res: Response, next: NextFunction) {
    try {
        const id = String(req.params.id);
        const pageNumber = Number(req.params.page);
        const notFound = () => res.status(404).json({ error: { code: "PAGE_NOT_FOUND", message: "Page not found." } });
        if (!UUID_PATTERN.test(id) || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 50) return notFound();

        const document = await prisma.document.findFirst({
            where: { id, organizationId: req.organizationId! },
            select: { storageKey: true, contentType: true },
        });
        if (!document || document.contentType !== "application/pdf") return notFound();

        const object = await storage.read(document.storageKey);
        if (!object) {
            return res.status(404).json({ error: { code: "FILE_NOT_FOUND", message: "The original file for this document is not available." } });
        }
        const chunks: Buffer[] = [];
        for await (const chunk of object.stream) chunks.push(chunk as Buffer);

        const png = await renderPdfPage(Buffer.concat(chunks), pageNumber).catch(() => null);
        if (!png) return notFound();

        res.set({ "Content-Type": "image/png", "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" });
        res.send(png);
    } catch (error) {
        next(error);
    }
}

// GET /api/documents/:id — everything the detail page needs: metadata,
// processing info, the extracted record, validation issues and possible
// duplicates. Org-scoped like every other document route.
export async function getDocument(req:Request,res:Response,next:NextFunction){
    try {
        const id = String(req.params.id);
        const organizationId = req.organizationId!;
        const notFound = () => res.status(404).json({
            error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." },
        });
        if (!UUID_PATTERN.test(id)) return notFound();

        const document = await prisma.document.findFirst({
            where: { id, organizationId },
            select: {
                id: true,
                originalFilename: true,
                contentType: true,
                sizeBytes: true,
                status: true,
                failureCode: true,
                attemptCount: true,
                createdAt: true,
                updatedAt: true,
                storageKey: true,
                sha256: true,
                uploadedBy: { select: { email: true } },
                expense: { select: { ...EXPENSE_DETAIL_SELECT, extractionPayload: true } },
            },
        });
        if (!document) return notFound();

        const { storageKey, sha256, expense: expenseWithPayload, ...meta } = document;
        // The payload itself stays private; only the source regions are derived from it
        const { extractionPayload, ...expenseFields } = expenseWithPayload ?? { extractionPayload: null };
        const expense = expenseWithPayload ? (expenseFields as Omit<typeof expenseWithPayload, "extractionPayload">) : null;

        // Possible duplicates (§12): same file bytes, or same supplier + number + date + total.
        // Shown as warnings — the reviewer decides.
        const sameFile = await prisma.document.findMany({
            where: { organizationId, sha256, NOT: { id } },
            select: { id: true, originalFilename: true, status: true },
            take: 5,
        });
        const sameDetails = expense?.supplierName && expense.issueDate && expense.totalMinor !== null
            ? await prisma.expenseRecord.findMany({
                where: {
                    organizationId,
                    NOT: { documentId: id },
                    supplierName: { equals: expense.supplierName, mode: "insensitive" },
                    documentNumber: expense.documentNumber,
                    issueDate: expense.issueDate,
                    totalMinor: expense.totalMinor,
                },
                select: { document: { select: { id: true, originalFilename: true, status: true } } },
                take: 5,
            })
            : [];

        const duplicates = [
            ...sameFile.map((d) => ({ ...d, reason: "SAME_FILE" as const })),
            ...sameDetails
                .map((e) => ({ ...e.document, reason: "SAME_DETAILS" as const }))
                .filter((d) => !sameFile.some((f) => f.id === d.id)),
        ];

        const issues: ValidationIssue[] = expense ? validateExpense(expense) : [];
        if (duplicates.length > 0) {
            issues.push({
                code: "POSSIBLE_DUPLICATE",
                severity: "warning",
                message: duplicates.length === 1
                    ? `This may be a duplicate of "${duplicates[0]!.originalFilename}".`
                    : `This may duplicate ${duplicates.length} other documents.`,
            });
        }

        // Supplier memory, live: compare this document's tax rate with the
        // supplier's approved history (only while it's still being reviewed)
        if (expense?.reviewStatus === "needs_review" && (expense.supplierTaxId || expense.supplierName)) {
            const profile = await findSupplierHistory(
                organizationId,
                { supplierTaxId: expense.supplierTaxId, supplierName: expense.supplierName },
                id,
            ).catch(() => null);
            const message = profile ? unusualTaxRate(profile, expense.subtotalMinor, expense.taxMinor) : null;
            if (message) issues.push({ code: "UNUSUAL_TAX_RATE", severity: "warning", field: "taxMinor", message });
        }

        // Audit trail for the timeline (oldest first). before/after hold only
        // workflow fields and edited values — never extraction payloads.
        const events = await prisma.auditEvent.findMany({
            where: { documentId: id, organizationId },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: 200,
            select: {
                id: true,
                eventType: true,
                before: true,
                after: true,
                createdAt: true,
                actor: { select: { email: true } },
            },
        });

        res.json({
            document: { ...meta, fileAvailable: await storage.exists(storageKey) },
            expense,
            source: expense ? sourceRegions(extractionPayload, expense.confidenceByField) : null,
            memory: expense ? memorySummary(extractionPayload, expense.confidenceByField) : null,
            issues,
            duplicates,
            events,
        });
    } catch (error) {
        next(error);
    }
}


// Where each extracted value was read on the original (fractions of the page),
// for the review screen's click-to-source highlight. Only fields that are still
// the machine's reading: once a reviewer edits a value it's removed from
// confidenceByField, and its old location no longer applies.
type SourceRegion = { page: number; x: number; y: number; w: number; h: number; text: string | null };

function sourceRegions(payload: unknown, confidenceByField: unknown) {
    const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const scores = confidenceByField && typeof confidenceByField === "object" ? (confidenceByField as Record<string, unknown>) : {};
    const rawRegions = p.regions && typeof p.regions === "object" ? (p.regions as Record<string, unknown>) : {};
    const evidence = p.evidence && typeof p.evidence === "object" ? (p.evidence as Record<string, unknown>) : {};
    const fraction = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

    const regions: Record<string, SourceRegion> = {};
    for (const [field, value] of Object.entries(rawRegions)) {
        const box = value as Record<string, unknown>;
        if (typeof scores[field] !== "number" || !((scores[field] as number) > 0)) continue;
        if (!Number.isInteger(box.page) || !fraction(box.x) || !fraction(box.y) || !fraction(box.w) || !fraction(box.h)) continue;
        regions[field] = {
            page: box.page as number,
            x: box.x as number,
            y: box.y as number,
            w: box.w as number,
            h: box.h as number,
            text: typeof evidence[field] === "string" ? (evidence[field] as string).slice(0, 200) : null,
        };
    }
    return {
        kind: typeof p.source === "string" ? p.source : null, // pdf-text | pdf-ocr | image-ocr (null for the mock)
        pages: typeof p.pages === "number" ? p.pages : 1,
        regions,
    };
}

// Which fields supplier memory filled at extraction, and from what. Like the
// source regions, a field drops out once a reviewer edits it.
function memorySummary(payload: unknown, confidenceByField: unknown) {
    const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const memory = p.memory && typeof p.memory === "object" ? (p.memory as Record<string, unknown>) : null;
    if (!memory || typeof memory.supplier !== "string") return null;
    const scores = confidenceByField && typeof confidenceByField === "object" ? (confidenceByField as Record<string, unknown>) : {};

    const filled: Record<string, { read: string | null; reason: string }> = {};
    for (const fill of Array.isArray(memory.filled) ? memory.filled : []) {
        const f = fill as Record<string, unknown>;
        if (typeof f.field !== "string" || typeof scores[f.field] !== "number") continue;
        filled[f.field] = { read: typeof f.read === "string" ? f.read : null, reason: typeof f.reason === "string" ? f.reason : "" };
    }
    return {
        supplier: memory.supplier,
        matchedBy: memory.matchedBy === "gstin" ? "gstin" : "name",
        invoiceCount: typeof memory.invoiceCount === "number" ? memory.invoiceCount : 0,
        filled,
    };
}

const EDITABLE_EXPENSE_FIELDS = [
  "supplierName",
  "supplierTaxId",
  "documentNumber",
  "issueDate",
  "currencyCode",
  "subtotalMinor",
  "taxMinor",
  "totalMinor",
] as const;

type EditableExpenseField = (typeof EDITABLE_EXPENSE_FIELDS)[number];

function parseNullableText(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === "") return null;

  if (typeof value !== "string") {
    throw new Error(`${field} must be text or null.`);
  }

  const normalized = value.trim();

  if (normalized.length > maxLength) {
    throw new Error(`${field} must be at most ${maxLength} characters.`);
  }

  return normalized || null;
}

function parseNullableMinor(value: unknown, field: string): number | null {
  if (value === null || value === "") return null;

  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value)
  ) {
    throw new Error(`${field} must be an integer minor-unit amount or null.`);
  }

  return value;
}

function parseNullableDate(value: unknown): Date | null {
  if (value === null || value === "") return null;

  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    throw new Error("Issue date must use YYYY-MM-DD format or be null.");
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error("Issue date is invalid.");
  }

  return date;
}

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

export async function approveExpenseRecord(req:Request ,res:Response,next:NextFunction){
  const id = String(req.params.id);
  const organizationId = req.organizationId!;
  const actorUserId = req.user!.id;

  if(!UUID_PATTERN.test(id)){
    return res.status(404).json({
      error :{
        code: "DOCUMENT_NOT_FOUND",
        message:"Document not found.",
      },
    });
   
  }
  try{
    const result = await prisma.$transaction(async (tx)=>{
      const document = await tx.document.findFirst({
        where : {id,organizationId},
        select:{
          id:true,
          status:true,
          expense:true,
        },
      });
       if(!document || !document.expense){
      return {kind : "NOT_FOUND" as const};
    }
    const expense = document.expense;
    if(
      document.status !== DocumentStatus.needs_review ||
      expense.reviewStatus !== "needs_review"
    ){
      return {kind : "LOCKED" as const};
    }
    const issues = validateExpense(expense);
    const errors = issues.filter(
      (issue)=> issue.severity === "error",
    );
    if(errors.length > 0){
      return{
        kind : "VALIDATION_FAILED" as const,
        issues,
      };
    }
    const approvedAt = new Date();

    const expenseUpdate = await tx.expenseRecord.updateMany({
      where:{
        documentId : id,
        organizationId,
        reviewStatus : "needs_review",
      },
      data : {
        reviewStatus : "approved",
        approvedByUserId : actorUserId,
        approvedAt,
      },
    });
    if(expenseUpdate.count !== 1){
      throw new Error("APPROVAL_CONFLICT");
    }

    // Guard on the *current* status (needs_review). This used to check
    // `status: approved`, which never matched → count 0 → APPROVAL_CONFLICT (409)
    const documentUpdate = await tx.document.updateMany({
      where : {
        id,
        organizationId,
        status : DocumentStatus.needs_review,
      },
      data:{
        status : DocumentStatus.approved,
      },
    });

    if(documentUpdate.count !== 1){
      throw new Error("APPROVAL_CONFLICT");
    }
    await tx.auditEvent.create({
      data:{
        organizationId,
        documentId : id,
        actorUserId,
        eventType:AuditEventType.approved,
        before:{
          documentStatus : document.status,
          reviewStatus : expense.reviewStatus,
        },
        after : {
          documentStatus : DocumentStatus.approved,
          reviewStatus : "approved",
          approvedByUserId: actorUserId,
          approvedAt: approvedAt.toISOString(),
          },
        },
      });

      const approvedExpense = await tx.expenseRecord.findUniqueOrThrow({
        where: { documentId: id },
        select: EXPENSE_DETAIL_SELECT,
      });

      return {
        kind: "OK" as const,
        expense: approvedExpense,
      };
    });

    if (result.kind === "NOT_FOUND") {
      return res.status(404).json({
        error: {
          code: "DOCUMENT_NOT_FOUND",
          message: "Document not found.",
        },
      });
    }

    if (result.kind === "LOCKED") {
      return res.status(409).json({
        error: {
          code: "EXPENSE_NOT_APPROVABLE",
          message: "Only documents awaiting review can be approved.",
        },
      });
    }

    if (result.kind === "VALIDATION_FAILED") {
      return res.status(422).json({
        error: {
          code: "EXPENSE_VALIDATION_FAILED",
          message: "Fix all validation errors before approving this expense.",
        },
        issues: result.issues,
      });
    }

    return res.json({
      expense: result.expense,
      status: DocumentStatus.approved,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "APPROVAL_CONFLICT"
    ) {
      return res.status(409).json({
        error: {
          code: "APPROVAL_CONFLICT",
          message: "This document changed during approval. Refresh and try again.",
        },
      });
    }

    next(error);
  }
}
// POST /api/documents/:id/archive — takes a document out of the active
// workflow without deleting anything (spec: "archive without deleting history").
// Allowed from any status except `processing` (a job is running) and `archived`.
export async function archiveDocument(req:Request,res:Response,next:NextFunction){
  try {
    const id = String(req.params.id);
    const organizationId = req.organizationId!;
    const actorUserId = req.user!.id;

    if (!UUID_PATTERN.test(id)) {
      return res.status(404).json({ error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." } });
    }

    const result = await prisma.$transaction(async (tx) => {
      const document = await tx.document.findFirst({
        where: { id, organizationId },
        select: { status: true, expense: { select: { reviewStatus: true } } },
      });
      if (!document) return { kind: "NOT_FOUND" as const };
      if (document.status === DocumentStatus.archived) return { kind: "ALREADY_ARCHIVED" as const };
      if (document.status === DocumentStatus.processing) return { kind: "PROCESSING" as const };

      // Guarded by the status we just read, so a concurrent change can't be overwritten
      const updated = await tx.document.updateMany({
        where: { id, organizationId, status: document.status },
        data: { status: DocumentStatus.archived },
      });
      if (updated.count !== 1) return { kind: "CONFLICT" as const };

      if (document.expense) {
        await tx.expenseRecord.update({
          where: { documentId: id },
          data: { reviewStatus: ReviewStatus.archived },
        });
      }

      await tx.auditEvent.create({
        data: {
          organizationId,
          documentId: id,
          actorUserId,
          eventType: AuditEventType.archived,
          before: { documentStatus: document.status, reviewStatus: document.expense?.reviewStatus ?? null },
          after: { documentStatus: DocumentStatus.archived, reviewStatus: document.expense ? ReviewStatus.archived : null },
        },
      });
      return { kind: "OK" as const };
    });

    switch (result.kind) {
      case "NOT_FOUND":
        return res.status(404).json({ error: { code: "DOCUMENT_NOT_FOUND", message: "Document not found." } });
      case "ALREADY_ARCHIVED":
        return res.status(409).json({ error: { code: "ALREADY_ARCHIVED", message: "This document is already archived." } });
      case "PROCESSING":
        return res.status(409).json({
          error: { code: "DOCUMENT_PROCESSING", message: "Wait for processing to finish before archiving this document." },
        });
      case "CONFLICT":
        return res.status(409).json({
          error: { code: "ARCHIVE_CONFLICT", message: "This document changed while archiving. Refresh and try again." },
        });
      default:
        return res.json({ status: DocumentStatus.archived });
    }
  } catch (error) {
    next(error);
  }
}
