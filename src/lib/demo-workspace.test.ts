// Unit tests for the one-click demo workspace contents. Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDemoDocuments, demoEmail, demoExpiresAt, isDemoExpired, DEMO_EMAIL_DOMAIN } from "./demo-workspace.ts";
import { validateExpense } from "./validation.ts";
import { makeInvoicePdf } from "./sample-pdf.ts";

const NOW = new Date("2026-12-12T10:00:00Z");

describe("demo workspace documents", () => {
  const docs = buildDemoDocuments(NOW);

  it("covers every step of the workflow", () => {
    const statuses = new Set(docs.map((d) => d.status));
    for (const status of ["uploaded", "needs_review", "approved", "failed", "archived"]) {
      assert.ok(statuses.has(status as never), `missing ${status}`);
    }
  });

  it("has an extraction for every document past extraction, and none before it", () => {
    for (const doc of docs) {
      const extracted = doc.status !== "uploaded" && doc.status !== "failed";
      assert.equal(doc.expense !== null, extracted, doc.filename);
    }
  });

  it("only the lunch receipt fails validation, with a total mismatch", () => {
    for (const doc of docs) {
      if (!doc.expense) continue;
      const errors = validateExpense({ ...doc.expense, confidenceByField: null })
        .filter((i) => i.severity === "error")
        .map((i) => i.code);
      if (doc.filename === "client-lunch-receipt.pdf") assert.deepEqual(errors, ["TOTAL_MISMATCH"]);
      else assert.deepEqual(errors, [], doc.filename);
    }
  });

  it("raises no GSTIN warning (the sample GSTINs are checksum-valid)", () => {
    for (const doc of docs) {
      if (!doc.expense) continue;
      const codes = validateExpense({ ...doc.expense, confidenceByField: null }).map((i) => i.code);
      assert.ok(!codes.includes("INVALID_TAX_ID"), doc.filename);
    }
  });

  it("dates everything relative to now, never in the future", () => {
    for (const doc of docs) {
      assert.ok(doc.uploadedAt.getTime() <= NOW.getTime(), doc.filename);
      if (doc.expense) assert.ok(doc.expense.issueDate.getTime() <= NOW.getTime(), doc.filename);
    }
  });

  it("produces a real PDF for each document", () => {
    for (const doc of docs) {
      assert.equal(makeInvoicePdf(doc.invoice).subarray(0, 5).toString(), "%PDF-");
    }
  });
});

describe("demo workspace lifetime", () => {
  it("expires 24 hours after it is created", () => {
    const expires = demoExpiresAt(NOW);
    assert.equal(expires.getTime() - NOW.getTime(), 24 * 60 * 60 * 1000);
    assert.equal(isDemoExpired(expires, NOW), false);
    assert.equal(isDemoExpired(expires, expires), true);
  });

  it("never expires a real organization", () => {
    assert.equal(isDemoExpired(null, new Date("2100-01-01")), false);
  });

  it("uses an address on a reserved, undeliverable domain", () => {
    assert.equal(demoEmail("ab12cd34"), `demo-ab12cd34@${DEMO_EMAIL_DOMAIN}`);
    assert.ok(DEMO_EMAIL_DOMAIN.endsWith(".invalid"));
  });
});
