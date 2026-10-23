import type {Request,Response,NextFunction} from "express";
import { DocumentStatus, type Prisma } from "@prisma/client";
import  prisma  from "../lib/prisma.js";

const DOCUMENT_STATUSES = Object.values(DocumentStatus);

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
