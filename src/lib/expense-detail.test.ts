// Unit tests for what the browser may see of an extraction. Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EXPENSE_DETAIL_SELECT, memorySummary, sourceRegions } from "./expense-detail.ts";

const box = { page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.04 };

describe("sourceRegions", () => {
  it("returns the box and evidence line for each field still read by the machine", () => {
    const result = sourceRegions(
      { source: "pdf-text", pages: 2, regions: { totalMinor: box }, evidence: { totalMinor: "Total Rs. 2,891.00" } },
      { totalMinor: 0.99 },
    );
    assert.deepEqual(result, {
      kind: "pdf-text",
      pages: 2,
      regions: { totalMinor: { ...box, text: "Total Rs. 2,891.00" } },
    });
  });

  it("drops a field the reviewer edited (its confidence was removed)", () => {
    const result = sourceRegions({ regions: { totalMinor: box, supplierName: box } }, { supplierName: 0.9 });
    assert.deepEqual(Object.keys(result.regions), ["supplierName"]);
  });

  it("ignores boxes outside the page and malformed payloads", () => {
    const result = sourceRegions({ regions: { totalMinor: { ...box, x: 1.4 }, taxMinor: { ...box, page: "1" } } }, { totalMinor: 1, taxMinor: 1 });
    assert.deepEqual(result.regions, {});
    assert.deepEqual(sourceRegions(null, null), { kind: null, pages: 1, regions: {} });
  });
});

describe("memorySummary", () => {
  it("lists the fields supplier memory filled that are still unedited", () => {
    const payload = {
      memory: {
        supplier: "Office World Supplies",
        matchedBy: "gstin",
        invoiceCount: 3,
        filled: [
          { field: "supplierName", read: "0ffice W0rld", reason: "garbled" },
          { field: "currencyCode", read: null, reason: "missing" },
        ],
      },
    };
    const result = memorySummary(payload, { supplierName: 0.95 });
    assert.deepEqual(result, {
      supplier: "Office World Supplies",
      matchedBy: "gstin",
      invoiceCount: 3,
      filled: { supplierName: { read: "0ffice W0rld", reason: "garbled" } },
    });
  });

  it("is null when the supplier wasn't recognised", () => {
    assert.equal(memorySummary({}, {}), null);
  });
});

describe("EXPENSE_DETAIL_SELECT", () => {
  it("never selects the restricted extraction payload", () => {
    assert.ok(!("extractionPayload" in EXPENSE_DETAIL_SELECT));
  });
});
