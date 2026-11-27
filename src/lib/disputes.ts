// Rules for exceptions: disputes with suppliers, approving with an exception,
// deleting, restoring. Pure functions (no database), so every rule is tested.
//
// The principle: a supplier's invoice is a legal document. When the *scan*
// misread it, the reviewer fixes the field. When the *invoice itself* is
// wrong, nobody edits it to look right: the problem is raised with the
// supplier, who answers with a credit note or revised invoice, or the buyer
// accepts it as printed and records why.

import { supplierKey } from "./supplier-memory.ts";
import type { ValidationIssue } from "./validation.ts";

/** Errors a reviewer may approve past, with a written reason. A missing total
 *  or an invalid currency can never be approved: there'd be nothing to pay. */
export const OVERRIDABLE_ERRORS = new Set<ValidationIssue["code"]>(["TOTAL_MISMATCH"]);

/** Issues that point at the supplier's invoice (worth raising with them), as opposed to a misread scan. */
const SUPPLIER_PROBLEMS = new Set<ValidationIssue["code"]>(["TOTAL_MISMATCH", "UNUSUAL_TAX_RATE", "INVALID_TAX_ID", "NEGATIVE_AMOUNT"]);

export const MAX_NOTE_LENGTH = 500;
export const MAX_SUBJECT_LENGTH = 255;
export const MAX_MESSAGE_LENGTH = 5000;

/**
 * Errors that still block approval. With an exception reason, only the
 * overridable ones are lifted.
 */
export function blockingErrors(issues: ValidationIssue[], options: { withException: boolean }): ValidationIssue[] {
  return issues.filter((issue) => issue.severity === "error" && !(options.withException && OVERRIDABLE_ERRORS.has(issue.code)));
}

/** True when the only errors are ones an exception can cover (so "Approve with exception" makes sense). */
export function canApproveWithException(issues: ValidationIssue[]): boolean {
  const errors = issues.filter((issue) => issue.severity === "error");
  return errors.length > 0 && blockingErrors(issues, { withException: true }).length === 0;
}

/** True when an issue is about the supplier's invoice, so a dispute is the right next step. */
export function hasSupplierProblem(issues: ValidationIssue[]): boolean {
  return issues.some((issue) => SUPPLIER_PROBLEMS.has(issue.code));
}

export type DraftInput = {
  organizationName: string;
  supplierName: string | null;
  supplierTaxId: string | null;
  documentNumber: string | null;
  issueDate: Date | null;
  currencyCode: string | null;
  subtotalMinor: number | null;
  taxMinor: number | null;
  totalMinor: number | null;
};

export function formatMinor(minor: number, currency: string | null): string {
  try {
    const formatter = new Intl.NumberFormat("en-IN", { style: "currency", currency: currency ?? "INR" });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(minor / 10 ** digits);
  } catch {
    return (minor / 100).toFixed(2);
  }
}

function formatDay(date: Date) {
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/**
 * A ready-to-send message to the supplier describing what's wrong, from the
 * problems the checks found. The reviewer can edit it before sending.
 */
export function draftDisputeMessage(input: DraftInput, issues: ValidationIssue[]): { subject: string; message: string } {
  const money = (minor: number) => formatMinor(minor, input.currencyCode);
  const reference = [
    input.documentNumber ? `invoice ${input.documentNumber}` : "your invoice",
    input.issueDate ? `dated ${formatDay(input.issueDate)}` : null,
  ]
    .filter(Boolean)
    .join(" ");

  const problems: string[] = [];
  const has = (code: ValidationIssue["code"]) => issues.some((issue) => issue.code === code);
  const { subtotalMinor: subtotal, taxMinor: tax, totalMinor: total } = input;

  if (has("TOTAL_MISMATCH") && subtotal !== null && tax !== null && total !== null) {
    const expected = subtotal + tax;
    problems.push(
      `The total doesn't add up: subtotal ${money(subtotal)} + tax ${money(tax)} = ${money(expected)}, ` +
        `but the total due shows ${money(total)} (a difference of ${money(Math.abs(total - expected))}).`,
    );
  }
  if (has("UNUSUAL_TAX_RATE") && subtotal && tax !== null) {
    const rate = Math.round((tax / subtotal) * 1000) / 10;
    problems.push(
      `The tax charged is ${rate}% of the subtotal (${money(tax)} on ${money(subtotal)}), which differs from your previous invoices to us. Please confirm the correct tax rate.`,
    );
  }
  if (has("INVALID_TAX_ID") && input.supplierTaxId) {
    problems.push(`The GSTIN printed on the invoice (${input.supplierTaxId}) doesn't pass the GSTIN check. Please confirm your registration number.`);
  }
  if (has("NEGATIVE_AMOUNT")) {
    problems.push("The invoice shows a negative amount. If this is a credit, please send it as a credit note.");
  }
  if (problems.length === 0) problems.push("[Describe the problem here]");

  const subject = `Query on ${reference}`.slice(0, MAX_SUBJECT_LENGTH);
  const message = [
    `Dear ${input.supplierName ?? "Sir/Madam"},`,
    "",
    `We have received ${reference}${total !== null ? ` for ${money(total)}` : ""}, and found the following:`,
    "",
    ...problems.map((problem) => `- ${problem}`),
    "",
    "Please send a revised invoice or a credit note so we can process the payment.",
    "",
    "Regards,",
    input.organizationName,
  ].join("\n");
  return { subject: subject.charAt(0).toUpperCase() + subject.slice(1), message };
}

/** The supplier's email from an earlier dispute with the same supplier (most recent first). */
export function rememberedSupplierEmail(
  supplierName: string | null,
  earlier: { supplierName: string | null; supplierEmail: string | null }[],
): string | null {
  if (!supplierName) return null;
  const key = supplierKey(supplierName);
  if (!key) return null;
  return earlier.find((d) => d.supplierEmail && d.supplierName && supplierKey(d.supplierName) === key)?.supplierEmail ?? null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return value.length <= 320 && EMAIL_PATTERN.test(value);
}

/** Why a document can't be permanently deleted, or null if it can. */
export function deleteBlocker(doc: {
  status: string;
  approvedAt: Date | null;
  /** Approved at some point, even if reopened since (from the history) */
  everApproved: boolean;
  disputeCount: number;
  correctionCount: number;
}): string | null {
  if (doc.status === "processing") return "Wait for processing to finish before deleting this document.";
  if (doc.approvedAt) return "Approved invoices are financial records and can't be deleted. Archive it instead.";
  // Approve → reopen → delete must not erase a record that was approved (and maybe exported)
  if (doc.everApproved) return "This invoice was approved before, so its record is kept. Archive it instead.";
  if (doc.disputeCount > 0) return "This invoice has a dispute history with the supplier. Archive it instead.";
  if (doc.correctionCount > 0) return "This document resolved a dispute as the supplier's correction. Archive it instead.";
  return null;
}

/**
 * Where an archived document goes back to: the status it had when it was
 * archived. A document that was replaced by a supplier's correction stays
 * closed (restoring it would count the same purchase twice).
 */
export function restoreTarget(previous: { documentStatus: unknown; reviewStatus: unknown } | null, replaced: boolean) {
  if (replaced) return null;
  const allowed = ["uploaded", "needs_review", "approved", "failed"] as const;
  const status = allowed.find((s) => s === previous?.documentStatus) ?? "needs_review";
  const review = status === "approved" ? "approved" : status === "needs_review" ? "needs_review" : null;
  return { documentStatus: status, reviewStatus: review } as const;
}
