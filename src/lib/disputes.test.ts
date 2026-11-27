// Unit tests for exception rules (disputes, approve with exception, delete, restore). Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  blockingErrors,
  canApproveWithException,
  deleteBlocker,
  draftDisputeMessage,
  hasSupplierProblem,
  rememberedSupplierEmail,
  restoreTarget,
} from "./disputes.ts";
import type { ValidationIssue } from "./validation.ts";

const issue = (code: ValidationIssue["code"], severity: ValidationIssue["severity"] = "error"): ValidationIssue => ({ code, severity, message: code });

describe("approve with exception", () => {
  it("lifts only a total mismatch, never a missing field", () => {
    const mismatch = [issue("TOTAL_MISMATCH"), issue("LOW_CONFIDENCE", "warning")];
    assert.equal(blockingErrors(mismatch, { withException: false }).length, 1);
    assert.equal(blockingErrors(mismatch, { withException: true }).length, 0);
    assert.equal(canApproveWithException(mismatch), true);

    const missingTotal = [issue("TOTAL_MISMATCH"), issue("MISSING_FIELD")];
    assert.deepEqual(blockingErrors(missingTotal, { withException: true }).map((i) => i.code), ["MISSING_FIELD"]);
    assert.equal(canApproveWithException(missingTotal), false);
  });

  it("isn't offered when there's nothing to override", () => {
    assert.equal(canApproveWithException([issue("LOW_CONFIDENCE", "warning")]), false);
    assert.equal(canApproveWithException([]), false);
  });

  it("suggests a dispute for problems in the supplier's invoice, not for a misread", () => {
    assert.equal(hasSupplierProblem([issue("TOTAL_MISMATCH")]), true);
    assert.equal(hasSupplierProblem([issue("UNUSUAL_TAX_RATE", "warning")]), true);
    assert.equal(hasSupplierProblem([issue("LOW_CONFIDENCE", "warning"), issue("MISSING_FIELD")]), false);
  });
});

describe("draftDisputeMessage", () => {
  const invoice = {
    organizationName: "Demo Traders",
    supplierName: "Apex Office Solutions",
    supplierTaxId: null,
    documentNumber: "AOS-3310",
    issueDate: new Date("2026-10-12T00:00:00Z"),
    currencyCode: "INR",
    subtotalMinor: 1_755_000,
    taxMinor: 315_900,
    totalMinor: 2_095_900,
  };

  it("explains a total that doesn't add up, with the numbers", () => {
    const { subject, message } = draftDisputeMessage(invoice, [issue("TOTAL_MISMATCH")]);
    assert.equal(subject, "Query on invoice AOS-3310 dated 12 Oct 2026");
    assert.match(message, /^Dear Apex Office Solutions,/);
    assert.match(message, /subtotal ₹17,550\.00 \+ tax ₹3,159\.00 = ₹20,709\.00, but the total due shows ₹20,959\.00 \(a difference of ₹250\.00\)/);
    assert.match(message, /revised invoice or a credit note/);
    assert.match(message, /Demo Traders$/);
  });

  it("describes an unusual tax rate as a percentage of the subtotal", () => {
    const { message } = draftDisputeMessage({ ...invoice, taxMinor: 87_750, totalMinor: 1_842_750 }, [issue("UNUSUAL_TAX_RATE", "warning")]);
    assert.match(message, /tax charged is 5% of the subtotal/);
  });

  it("leaves a placeholder when no problem was detected, and copes with missing details", () => {
    const { subject, message } = draftDisputeMessage({ ...invoice, documentNumber: null, issueDate: null, supplierName: null }, []);
    assert.equal(subject, "Query on your invoice");
    assert.match(message, /Dear Sir\/Madam,/);
    assert.match(message, /\[Describe the problem here\]/);
  });
});

describe("rememberedSupplierEmail", () => {
  it("finds the latest email used for the same supplier, despite spelling", () => {
    const earlier = [
      { supplierName: "Other Co", supplierEmail: "billing@other.example" },
      { supplierName: "Apex Office Solutions Pvt Ltd", supplierEmail: "accounts@apex.example" },
    ];
    assert.equal(rememberedSupplierEmail("APEX OFFICE SOLUTIONS", earlier), "accounts@apex.example");
    assert.equal(rememberedSupplierEmail("Someone New", earlier), null);
    assert.equal(rememberedSupplierEmail(null, earlier), null);
  });
});

describe("delete and restore", () => {
  const draft = { status: "needs_review", approvedAt: null, everApproved: false, disputeCount: 0, correctionCount: 0 };

  it("deletes only documents that never became financial records", () => {
    assert.equal(deleteBlocker(draft), null);
    assert.equal(deleteBlocker({ ...draft, status: "failed" }), null);
    assert.match(deleteBlocker({ ...draft, status: "archived", approvedAt: new Date() })!, /financial records/);
    assert.match(deleteBlocker({ ...draft, everApproved: true })!, /approved before/); // approve → reopen → delete
    assert.match(deleteBlocker({ ...draft, disputeCount: 1 })!, /dispute history/);
    assert.match(deleteBlocker({ ...draft, correctionCount: 1 })!, /correction/);
    assert.match(deleteBlocker({ ...draft, status: "processing" })!, /processing/);
  });

  it("restores to the status before archiving, except a replaced invoice", () => {
    assert.deepEqual(restoreTarget({ documentStatus: "approved", reviewStatus: "approved" }, false), {
      documentStatus: "approved",
      reviewStatus: "approved",
    });
    assert.deepEqual(restoreTarget({ documentStatus: "failed", reviewStatus: null }, false), { documentStatus: "failed", reviewStatus: null });
    assert.equal(restoreTarget({ documentStatus: "needs_review", reviewStatus: "needs_review" }, true), null);
    // No record of the earlier status: back to review
    assert.equal(restoreTarget(null, false)?.documentStatus, "needs_review");
  });
});
