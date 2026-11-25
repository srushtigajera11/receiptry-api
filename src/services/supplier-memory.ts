// Reads a supplier's approved history from the database and turns it into a
// profile with the pure rules in lib/supplier-memory.ts (see there for the idea).

import prisma from "../lib/prisma.ts";
import { isValidGstin } from "../lib/gstin.ts";
import { buildProfile, NAME_MATCH_THRESHOLD, supplierKey, supplierSimilarity, type SupplierProfile } from "../lib/supplier-memory.ts";

export * from "../lib/supplier-memory.ts";

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

/** How many recent approved invoices make up a supplier's profile. */
const HISTORY_SIZE = 25;
/** Distinct supplier names compared when matching by name. */
const NAME_CANDIDATES = 1000;

const HISTORY_SELECT = { supplierName: true, supplierTaxId: true, currencyCode: true, subtotalMinor: true, taxMinor: true } as const;

/**
 * Finds the supplier's profile in this organization's approved history:
 * first by a checksum-valid GSTIN, then by name similarity. Approved means a
 * person checked the values (archived-after-approval still counts).
 */
export async function findSupplierHistory(
  organizationId: string,
  lookup: { supplierTaxId: string | null; supplierName: string | null },
  excludeDocumentId?: string,
): Promise<SupplierProfile | null> {
  const approved = {
    organizationId,
    approvedAt: { not: null },
    ...(excludeDocumentId ? { NOT: { documentId: excludeDocumentId } } : {}),
  };

  // 1. A checksum-valid GSTIN identifies the supplier exactly
  const gstin = lookup.supplierTaxId?.trim().toUpperCase();
  const byGstin =
    gstin && isValidGstin(gstin)
      ? await prisma.expenseRecord.findMany({ where: { ...approved, supplierTaxId: gstin }, select: { supplierName: true }, take: HISTORY_SIZE })
      : [];

  // 2. Spellings of the same supplier: the GSTIN matches' names, else the closest name
  const candidates = await prisma.expenseRecord.findMany({
    where: { ...approved, supplierName: { not: null } },
    distinct: ["supplierName"],
    select: { supplierName: true },
    take: NAME_CANDIDATES,
  });
  const keys = new Set(byGstin.map((r) => (r.supplierName ? supplierKey(r.supplierName) : "")).filter(Boolean));
  const name = lookup.supplierName?.trim();
  if (keys.size === 0 && name && supplierKey(name)) {
    let best: { name: string; score: number } | null = null;
    for (const candidate of candidates) {
      const score = supplierSimilarity(name, candidate.supplierName!);
      if (score >= NAME_MATCH_THRESHOLD && (!best || score > best.score)) best = { name: candidate.supplierName!, score };
    }
    if (best) keys.add(supplierKey(best.name));
  }
  const names = candidates.map((c) => c.supplierName!).filter((n) => keys.has(supplierKey(n)));
  if (byGstin.length === 0 && names.length === 0) return null;

  // 3. The supplier's history: same GSTIN or same supplier name (an invoice whose
  //    GSTIN was missing or misread still counts toward name, currency, tax rate)
  const records = await prisma.expenseRecord.findMany({
    where: {
      ...approved,
      OR: [...(byGstin.length > 0 ? [{ supplierTaxId: gstin! }] : []), ...(names.length > 0 ? [{ supplierName: { in: names } }] : [])],
    },
    orderBy: { approvedAt: "desc" },
    take: HISTORY_SIZE,
    select: HISTORY_SELECT,
  });
  return buildProfile(records, byGstin.length > 0 ? "gstin" : "name");
}
