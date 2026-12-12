import type { Prisma } from "@prisma/client";

// What the browser may see of an expense record (pure: no database access).
// One select for every response that returns an expense (detail, edit,
// approve) so they all have the same shape, plus the parts of the restricted
// extractionPayload that are safe to show, derived explicitly.

// The expense fields clients may see — used by GET /:id and PATCH /:id/record
// so both return the same shape. extractionPayload, internal ids and the
// organization are deliberately left out (restricted, spec §10).
export const EXPENSE_DETAIL_SELECT = {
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
    approvalNote: true,
    updatedAt: true,
} satisfies Prisma.ExpenseRecordSelect;

// Where each extracted value was read on the original (fractions of the page),
// for the review screen's click-to-source highlight. Only fields that are still
// the machine's reading: once a reviewer edits a value it's removed from
// confidenceByField, and its old location no longer applies.
export type SourceRegion = { page: number; x: number; y: number; w: number; h: number; text: string | null };

export function sourceRegions(payload: unknown, confidenceByField: unknown) {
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
export function memorySummary(payload: unknown, confidenceByField: unknown) {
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
