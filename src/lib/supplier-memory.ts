// Supplier memory: Receiptry learns from the reviewer's corrections.
//
// There is no separate "learned" table. The memory IS the organization's
// approved invoices: values a person checked, corrected and approved. When a
// new document comes in from a supplier seen before (matched by GSTIN, or by a
// near-identical name), that history:
//   - fixes the supplier name to the spelling the reviewer approved,
//   - fills a missing or unreadable GSTIN,
//   - replaces a guessed currency,
//   - and flags an unusual tax rate on the review screen.
// Every filled value is labelled with where it came from ("3 approved invoices
// from Northwind"), never passed off as read from the page.
//
// This file holds the pure rules (unit-tested); services/supplier-memory.ts
// reads the history from the database.

import { isValidGstin } from "./gstin.ts";

// ---------------------------------------------------------------------------
// Name matching
// ---------------------------------------------------------------------------

const LEGAL_WORDS = new Set([
  "pvt", "private", "ltd", "limited", "llp", "llc", "inc", "incorporated", "corp", "corporation",
  "co", "company", "gmbh", "ag", "kg", "sro", "as", "sa", "plc", "pty", "bhd", "sdn", "bv", "nv", "the", "and",
]);

/** "Northwind Office Supplies Pvt. Ltd." → "northwind office supplies" (case, punctuation and legal form ignored). */
export function supplierKey(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // é → e
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/s\.\s?r\.\s?o\.?/g, " sro ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !LEGAL_WORDS.has(word))
    .join(" ");
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** 0–1 similarity of two supplier names after normalisation (1 = same supplier key). */
export function supplierSimilarity(a: string, b: string): number {
  const x = supplierKey(a);
  const y = supplierKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** Names this close are treated as the same supplier (absorbs OCR slips like "Ofice", "Supplles"). */
export const NAME_MATCH_THRESHOLD = 0.85;

// ---------------------------------------------------------------------------
// Profile from approved history
// ---------------------------------------------------------------------------

export type HistoryRecord = {
  supplierName: string | null;
  supplierTaxId: string | null;
  currencyCode: string | null;
  subtotalMinor: number | null;
  taxMinor: number | null;
};

export type SupplierProfile = {
  name: string;
  gstin: string | null;
  currencyCode: string | null;
  /** Tax as % of subtotal, in basis points (1800 = 18%), when the history is consistent. */
  typicalTaxRateBp: number | null;
  invoiceCount: number;
  matchedBy: "gstin" | "name";
};

function mostCommon<T>(values: (T | null)[]): T | null {
  const counts = new Map<T, number>();
  for (const value of values) if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

export function taxRateBp(subtotalMinor: number | null, taxMinor: number | null): number | null {
  if (subtotalMinor === null || taxMinor === null || subtotalMinor <= 0 || taxMinor < 0) return null;
  return Math.round((taxMinor / subtotalMinor) * 10_000);
}

/** Tax rates within this many basis points of the usual one count as "the same rate" (rounding, small items). */
const RATE_TOLERANCE_BP = 100;

export function buildProfile(records: HistoryRecord[], matchedBy: "gstin" | "name"): SupplierProfile | null {
  if (records.length === 0) return null;
  const name = mostCommon(records.map((r) => r.supplierName?.trim() || null));
  if (!name) return null;

  // A usual tax rate only when at least two approved invoices agree on it
  const rates = records.map((r) => taxRateBp(r.subtotalMinor, r.taxMinor)).filter((r): r is number => r !== null).sort((a, b) => a - b);
  const median = rates.length > 0 ? rates[Math.floor(rates.length / 2)]! : null;
  const consistent = median !== null && rates.length >= 2 && rates.every((rate) => Math.abs(rate - median) <= RATE_TOLERANCE_BP);

  return {
    name,
    gstin: mostCommon(records.map((r) => (r.supplierTaxId && isValidGstin(r.supplierTaxId) ? r.supplierTaxId : null))),
    currencyCode: mostCommon(records.map((r) => r.currencyCode)),
    typicalTaxRateBp: consistent ? median : null,
    invoiceCount: records.length,
    matchedBy,
  };
}

// ---------------------------------------------------------------------------
// Filling a new extraction
// ---------------------------------------------------------------------------

export type MemoryFields = {
  supplierName: string | null;
  supplierTaxId: string | null;
  currencyCode: string | null;
};

export type MemoryFill = {
  field: keyof MemoryFields;
  /** What was read from the page (null = nothing). */
  read: string | null;
  value: string;
  reason: string;
};

/** Confidence given to a value taken from approved history: trusted, but still visible as "from history". */
export const MEMORY_CONFIDENCE = 0.9;

/**
 * Decides which fields the supplier's history should fill or correct. Only
 * touches what is missing, unreadable or a guess; never overrides a value that
 * was read confidently and agrees with nothing in the history.
 */
export function planFills(fields: MemoryFields, confidence: Record<string, number>, profile: SupplierProfile): MemoryFill[] {
  const fills: MemoryFill[] = [];
  const invoices = `${profile.invoiceCount} approved ${profile.invoiceCount === 1 ? "invoice" : "invoices"}`;

  // Name: use the spelling the reviewer approved (fixes OCR slips and missing names)
  if (fields.supplierName !== profile.name) {
    const sameSupplier = !fields.supplierName || supplierSimilarity(fields.supplierName, profile.name) >= NAME_MATCH_THRESHOLD;
    if (sameSupplier || profile.matchedBy === "gstin") {
      fills.push({
        field: "supplierName",
        read: fields.supplierName,
        value: profile.name,
        reason: `Spelling from ${invoices}`,
      });
    }
  }

  // GSTIN: fill when missing or failing its checksum (a valid but different GSTIN could be another branch: leave it)
  if (profile.gstin && fields.supplierTaxId !== profile.gstin && (!fields.supplierTaxId || !isValidGstin(fields.supplierTaxId))) {
    fills.push({
      field: "supplierTaxId",
      read: fields.supplierTaxId,
      value: profile.gstin,
      reason: `GSTIN from ${invoices}`,
    });
  }

  // Currency: replace a guess (e.g. "no currency printed, assumed INR")
  if (profile.currencyCode && fields.currencyCode !== profile.currencyCode && !((confidence.currencyCode ?? 0) >= 0.8)) {
    fills.push({
      field: "currencyCode",
      read: fields.currencyCode,
      value: profile.currencyCode,
      reason: `Currency from ${invoices}`,
    });
  }

  return fills;
}

/** Warning text when a document's tax rate differs from the supplier's usual one, else null. */
export function unusualTaxRate(profile: SupplierProfile, subtotalMinor: number | null, taxMinor: number | null): string | null {
  const rate = taxRateBp(subtotalMinor, taxMinor);
  if (rate === null || profile.typicalTaxRateBp === null) return null;
  if (Math.abs(rate - profile.typicalTaxRateBp) <= RATE_TOLERANCE_BP) return null;
  const pct = (bp: number) => `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 1)}%`;
  return `${profile.name} usually charges ${pct(profile.typicalTaxRateBp)} tax (${profile.invoiceCount} approved invoices); this one is ${pct(rate)}. Check the tax amount.`;
}

