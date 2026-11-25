// Unit tests for supplier memory rules. Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildProfile, planFills, supplierKey, supplierSimilarity, unusualTaxRate, type HistoryRecord } from "./supplier-memory.ts";

const northwind = (overrides: Partial<HistoryRecord> = {}): HistoryRecord => ({
  supplierName: "Northwind Office Supplies Pvt Ltd",
  supplierTaxId: "27AAPFU0939F1ZV",
  currencyCode: "INR",
  subtotalMinor: 1_140_000,
  taxMinor: 205_200, // 18%
  ...overrides,
});

describe("supplier name matching", () => {
  it("ignores case, punctuation and legal form", () => {
    assert.equal(supplierKey("Northwind Office Supplies Pvt. Ltd."), "northwind office supplies");
    assert.equal(supplierKey("NORTHWIND OFFICE SUPPLIES PRIVATE LIMITED"), "northwind office supplies");
    assert.equal(supplierKey("Papírnictví Novák s.r.o."), "papirnictvi novak");
    assert.equal(supplierSimilarity("Shree & Sons", "Shree and Sons Ltd"), 1);
  });

  it("absorbs OCR slips but keeps different suppliers apart", () => {
    assert.ok(supplierSimilarity("Northwind Ofice Supplies Pvt Ltd", "Northwind Office Supplies Pvt Ltd") >= 0.85);
    assert.ok(supplierSimilarity("Northwlnd Office Supplles", "Northwind Office Supplies") >= 0.85);
    assert.ok(supplierSimilarity("Northwind Office Supplies", "Southwind Travel Agency") < 0.85);
    assert.ok(supplierSimilarity("Metro Cabs", "Metro Cafe") < 0.85);
  });
});

describe("buildProfile", () => {
  it("takes the most common approved values and a consistent tax rate", () => {
    const profile = buildProfile([northwind(), northwind(), northwind({ supplierName: "Northwind Office Supplies" })], "gstin")!;
    assert.equal(profile.name, "Northwind Office Supplies Pvt Ltd");
    assert.equal(profile.gstin, "27AAPFU0939F1ZV");
    assert.equal(profile.currencyCode, "INR");
    assert.equal(profile.typicalTaxRateBp, 1800);
    assert.equal(profile.invoiceCount, 3);
  });

  it("has no usual tax rate from one invoice or from rates that disagree", () => {
    assert.equal(buildProfile([northwind()], "name")!.typicalTaxRateBp, null);
    assert.equal(buildProfile([northwind(), northwind({ taxMinor: 57_000 })], "name")!.typicalTaxRateBp, null); // 18% vs 5%
  });

  it("ignores GSTINs that fail the checksum", () => {
    assert.equal(buildProfile([northwind({ supplierTaxId: "27AAPFU0939F1ZW" })], "name")!.gstin, null);
  });
});

describe("planFills", () => {
  const profile = buildProfile([northwind(), northwind(), northwind()], "name")!;

  it("corrects a misread name and fills a missing GSTIN", () => {
    const fills = planFills(
      { supplierName: "Northwind Ofice Supplies Pvt Ltd", supplierTaxId: null, currencyCode: "INR" },
      { supplierName: 0.86, currencyCode: 0.95 },
      profile,
    );
    assert.deepEqual(
      fills.map((f) => [f.field, f.read, f.value]),
      [
        ["supplierName", "Northwind Ofice Supplies Pvt Ltd", "Northwind Office Supplies Pvt Ltd"],
        ["supplierTaxId", null, "27AAPFU0939F1ZV"],
      ],
    );
    assert.match(fills[0]!.reason, /3 approved invoices/);
  });

  it("replaces a garbled GSTIN but never a different valid one (could be another branch)", () => {
    const garbled = planFills({ supplierName: profile.name, supplierTaxId: "27AAPFUO939F1Z2V", currencyCode: "INR" }, {}, profile);
    assert.deepEqual(garbled.map((f) => f.field), ["supplierTaxId"]);
    const otherBranch = planFills({ supplierName: profile.name, supplierTaxId: "29AABCL1234M1ZF", currencyCode: "INR" }, {}, profile);
    assert.deepEqual(otherBranch, []);
  });

  it("replaces a guessed currency, keeps a confidently read one", () => {
    const usd = buildProfile([northwind({ currencyCode: "USD" })], "gstin")!;
    assert.deepEqual(
      planFills({ supplierName: usd.name, supplierTaxId: usd.gstin, currencyCode: "INR" }, { currencyCode: 0.6 }, usd).map((f) => [f.field, f.value]),
      [["currencyCode", "USD"]],
    );
    assert.deepEqual(planFills({ supplierName: usd.name, supplierTaxId: usd.gstin, currencyCode: "EUR" }, { currencyCode: 0.95 }, usd), []);
  });

  it("does nothing when everything already agrees", () => {
    assert.deepEqual(planFills({ supplierName: profile.name, supplierTaxId: profile.gstin, currencyCode: "INR" }, { currencyCode: 0.95 }, profile), []);
  });
});

describe("unusualTaxRate", () => {
  const profile = buildProfile([northwind(), northwind()], "gstin")!;

  it("warns when the tax rate differs from the supplier's usual one", () => {
    const message = unusualTaxRate(profile, 1_000_000, 50_000); // 5%
    assert.match(message!, /usually charges 18% tax \(2 approved invoices\); this one is 5%/);
  });

  it("stays quiet for the usual rate (within rounding) or missing amounts", () => {
    assert.equal(unusualTaxRate(profile, 1_000_000, 180_040), null);
    assert.equal(unusualTaxRate(profile, null, 50_000), null);
  });
});
