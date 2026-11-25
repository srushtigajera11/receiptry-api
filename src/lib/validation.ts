import { isValidGstin, looksLikeGstin } from "./gstin.ts";

// Validation rules for extracted/edited expense data (spec §12).
// Runs on the server for display today (detail page), and will gate edits
// (Day 7) and approval (Day 8) — so the same rules apply everywhere (FR-5).

export type ExpenseFields = {
  supplierName: string | null;
  supplierTaxId: string | null;
  documentNumber: string | null;
  issueDate: Date | null;
  currencyCode: string | null;
  subtotalMinor: number | null;
  taxMinor: number | null;
  totalMinor: number | null;
  confidenceByField: unknown;
};

export type ValidationIssue = {
  code:
    | "MISSING_FIELD"
    | "UNSUPPORTED_CURRENCY"
    | "NEGATIVE_AMOUNT"
    | "TOTAL_MISMATCH"
    | "FUTURE_DATE"
    | "LOW_CONFIDENCE"
    | "POSSIBLE_DUPLICATE"
    | "INVALID_TAX_ID"
    | "UNUSUAL_TAX_RATE";
  /** "error" blocks approval; "warning" is a hint the reviewer should check. */
  severity: "error" | "warning";
  field?: keyof ExpenseFields;
  message: string;
};

export const REQUIRED_FOR_APPROVAL = ["supplierName", "issueDate", "currencyCode", "totalMinor"] as const;

const FIELD_LABELS: Record<string, string> = {
  supplierName: "Supplier",
  supplierTaxId: "GSTIN / tax ID",
  documentNumber: "Document number",
  issueDate: "Issue date",
  currencyCode: "Currency",
  subtotalMinor: "Subtotal",
  taxMinor: "Tax",
  totalMinor: "Total",
};

// Below this, an extracted value is flagged for a closer look. Confidence is a
// review hint, never proof (§12).
const LOW_CONFIDENCE = 0.8;
// subtotal + tax may differ from total by this many minor units (rounding).
const ROUNDING_TOLERANCE_MINOR = 1;

const SUPPORTED_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

export function validateExpense(fields: ExpenseFields): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const field of REQUIRED_FOR_APPROVAL) {
    const value = fields[field];
    if (value === null || (typeof value === "string" && value.trim() === "")) {
      issues.push({ code: "MISSING_FIELD", severity: "error", field, message: `${FIELD_LABELS[field]} is required.` });
    }
  }

  if (fields.currencyCode && !SUPPORTED_CURRENCIES.has(fields.currencyCode.toUpperCase())) {
    issues.push({
      code: "UNSUPPORTED_CURRENCY",
      severity: "error",
      field: "currencyCode",
      message: `"${fields.currencyCode}" is not a valid ISO currency code.`,
    });
  }

  for (const field of ["subtotalMinor", "taxMinor", "totalMinor"] as const) {
    const value = fields[field];
    if (value !== null && value < 0) {
      issues.push({ code: "NEGATIVE_AMOUNT", severity: "error", field, message: `${FIELD_LABELS[field]} can't be negative.` });
    }
  }

  const { subtotalMinor, taxMinor, totalMinor } = fields;
  if (subtotalMinor !== null && taxMinor !== null && totalMinor !== null) {
    const difference = subtotalMinor + taxMinor - totalMinor;
    if (Math.abs(difference) > ROUNDING_TOLERANCE_MINOR) {
      issues.push({
        code: "TOTAL_MISMATCH",
        severity: "error",
        field: "totalMinor",
        message: "Subtotal + tax doesn't match the total.",
      });
    }
  }

  // A GSTIN carries a checksum: a mismatch means a typo or an OCR misread
  const taxId = fields.supplierTaxId?.trim().toUpperCase();
  if (taxId && looksLikeGstin(taxId) && !isValidGstin(taxId)) {
    issues.push({
      code: "INVALID_TAX_ID",
      severity: "warning",
      field: "supplierTaxId",
      message: "This GSTIN doesn't pass the checksum. Check it against the document.",
    });
  }

  if (fields.issueDate && fields.issueDate.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
    issues.push({ code: "FUTURE_DATE", severity: "warning", field: "issueDate", message: "Issue date is in the future." });
  }

  if (fields.confidenceByField && typeof fields.confidenceByField === "object") {
    for (const [field, score] of Object.entries(fields.confidenceByField as Record<string, unknown>)) {
      // 0 means "not extracted" (e.g. receipts without a number) — not a low score
      if (typeof score === "number" && score > 0 && score < LOW_CONFIDENCE && field in FIELD_LABELS) {
        issues.push({
          code: "LOW_CONFIDENCE",
          severity: "warning",
          field: field as keyof ExpenseFields,
          message: `${FIELD_LABELS[field]} was read with low confidence (${Math.round(score * 100)}%). Please double-check it.`,
        });
      }
    }
  }

  return issues;
}
