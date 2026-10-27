import type {Request,Response,NextFunction} from "express";
import { createHash, randomUUID } from "node:crypto";
import { AuditEventType, DocumentStatus, type Prisma } from "@prisma/client";
import  prisma  from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { detectFileType, sanitizeFilename } from "../lib/file-type.ts";
import { requestProcessing } from "../services/processing.ts";
import { validateExpense, type ValidationIssue } from "../lib/validation.ts";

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

        const statusParam = req.query.status;
        let status: DocumentStatus | undefined;
        if (statusParam !== undefined && statusParam !== "") {
            if (typeof statusParam !== "string" || !DOCUMENT_STATUSES.includes(statusParam as DocumentStatus)) {
                return res.status(400).json({
                    error: {
                        code: "INVALID_STATUS",
                        message: `status must be one of: ${DOCUMENT_STATUSES.join(", ")}`,
                    },
                });
            }
            status = statusParam as DocumentStatus;
        }

        // Tenant boundary (FR-8): every query is scoped to the session's org.
        const orgScope: Prisma.DocumentWhereInput = { organizationId: req.organizationId! };
        const where: Prisma.DocumentWhereInput = status ? { ...orgScope, status } : orgScope;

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
            // Per-status totals for the filter tabs (always across all statuses)
            prisma.document.groupBy({
                by: ["status"],
                where: orgScope,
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
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    const originalFilename = sanitizeFilename(file.originalname, fileType.extension);

    let saved = false;
    try {
        // Same file uploaded before in this org? Still accepted — it's only a warning.
        const duplicate = await prisma.document.findFirst({
            where: { organizationId, sha256 },
            orderBy: { createdAt: "asc" },
            select: { id: true, originalFilename: true },
        });

        await storage.save(storageKey, file.buffer);
        saved = true;

        const [document] = await prisma.$transaction([
            prisma.document.create({
                data: {
                    id: documentId,
                    organizationId,
                    uploadedByUserId: req.user!.id,
                    storageKey,
                    originalFilename,
                    contentType: fileType.contentType,
                    sizeBytes: file.size,
                    sha256,
                    status: DocumentStatus.uploaded,
                },
                select: {
                    id: true,
                    originalFilename: true,
                    contentType: true,
                    sizeBytes: true,
                    status: true,
                    createdAt: true,
                },
            }),
            prisma.auditEvent.create({
                data: {
                    organizationId,
                    documentId,
                    actorUserId: req.user!.id,
                    eventType: AuditEventType.uploaded,
                    after: {
                        originalFilename,
                        contentType: fileType.contentType,
                        sizeBytes: file.size,
                        duplicateOfDocumentId: duplicate?.id ?? null,
                    },
                },
            }),
        ]);

        // Queue extraction. If Redis is down the upload still succeeds; the
        // document stays "uploaded" and can be processed later via /process.
        let processingQueued = false;
        try {
            const result = await requestProcessing({
                documentId, organizationId, actorUserId: req.user!.id, isRetry: false,
            });
            processingQueued = result.queued;
        } catch (queueError) {
            console.error("Could not queue extraction:", (queueError as Error).message);
        }

        return res.status(201).json({
            document: processingQueued ? { ...document, status: DocumentStatus.processing } : document,
            duplicateOf: duplicate,
            processingQueued,
        });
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

        const object = await storage.read(document.storageKey);
        if (!object) {
            return res.status(404).json({
                error: { code: "FILE_NOT_FOUND", message: "The original file for this document is not available." },
            });
        }

        const disposition = req.query.download === "1" ? "attachment" : "inline";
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
                expense: { select: EXPENSE_DETAIL_SELECT },
            },
        });
        if (!document) return notFound();

        const { storageKey, sha256, expense, ...meta } = document;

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

        res.json({
            document: { ...meta, fileAvailable: await storage.exists(storageKey) },
            expense,
            issues,
            duplicates,
        });
    } catch (error) {
        next(error);
    }
}


const EDITABLE_EXPENSE_FIELDS = [
  "supplierName",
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
      const updated = changed
        ? await tx.expenseRecord.update({
            where: { documentId: id },
            data,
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
