import type {Request,Response,NextFunction} from "express";
import { createHash, randomUUID } from "node:crypto";
import { AuditEventType, DocumentStatus, type Prisma } from "@prisma/client";
import  prisma  from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { detectFileType, sanitizeFilename } from "../lib/file-type.ts";
import { requestProcessing } from "../services/processing.ts";
import { validateExpense, type ValidationIssue } from "../lib/validation.ts";

const DOCUMENT_STATUSES = Object.values(DocumentStatus);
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
                // extractionPayload is deliberately not selected (restricted, spec §10)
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
                        confidenceByField: true,
                        reviewStatus: true,
                        approvedAt: true,
                        approvedBy: { select: { email: true } },
                        updatedAt: true,
                    },
                },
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
