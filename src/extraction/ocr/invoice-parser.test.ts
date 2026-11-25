// Unit tests for the rule-based invoice parser. Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isValidGstin, parseAmounts, parseDates, parseInvoiceText } from "./invoice-parser.ts";
import type { TextLine } from "./read-document.ts";

const TODAY = new Date("2026-11-17T12:00:00Z");
const lines = (text: string, confidence = 1): TextLine[] =>
  text
    .trim()
    .split("\n")
    .map((line) => ({ text: line.trim(), confidence }));
const parse = (text: string, confidence = 1) => parseInvoiceText(lines(text, confidence), { today: TODAY });

describe("parseAmounts", () => {
  it("reads Indian and international grouping as minor units", () => {
    assert.deepEqual(parseAmounts("Total   Rs. 1,25,000.00"), [12_500_000]);
    assert.deepEqual(parseAmounts("Amount $1,234.5"), [123_450]);
    assert.deepEqual(parseAmounts("Total 450"), [45_000]);
  });

  it("ignores tax rates and dates on the same line", () => {
    assert.deepEqual(parseAmounts("CGST @ 9% 135.00"), [13_500]);
    assert.deepEqual(parseAmounts("SGST (9.00 %)   Rs. 135.00"), [13_500]);
    assert.deepEqual(parseAmounts("Paid on 05/11/2026 Rs. 99.00"), [9_900]);
  });

  it("repairs common OCR slips", () => {
    assert.deepEqual(parseAmounts("Total 1O5.00"), [10_500]);
    assert.deepEqual(parseAmounts("Total 1, 250.00"), [125_000]);
  });
});

describe("parseDates", () => {
  it("reads numeric dates day-first, unless only month-first is valid", () => {
    assert.deepEqual(parseDates("13/10/2026").map((d) => d.iso), ["2026-10-13"]);
    assert.deepEqual(parseDates("10/13/2026").map((d) => d.iso), ["2026-10-13"]);
    assert.equal(parseDates("05-11-26")[0]?.iso, "2026-11-05");
    assert.equal(parseDates("05-11-26")[0]?.ambiguous, true);
    assert.deepEqual(parseDates("2026-10-21").map((d) => d.iso), ["2026-10-21"]);
  });

  it("reads month names in both orders", () => {
    assert.equal(parseDates("Date: 21 Oct 2026")[0]?.iso, "2026-10-21");
    assert.equal(parseDates("21-Oct-26")[0]?.iso, "2026-10-21");
    assert.equal(parseDates("3rd November, 2026")[0]?.iso, "2026-11-03");
    assert.equal(parseDates("Nov 3, 2026")[0]?.iso, "2026-11-03");
  });

  it("rejects impossible dates", () => {
    assert.deepEqual(parseDates("31/02/2026"), []);
  });
});

describe("isValidGstin", () => {
  it("checks the GSTIN checksum", () => {
    assert.equal(isValidGstin("27AAPFU0939F1ZV"), true);
    assert.equal(isValidGstin("27AAPFU0939F1ZW"), false);
    assert.equal(isValidGstin("27AAPFU0939F1Z"), false);
  });
});

describe("parseInvoiceText", () => {
  it("parses a digital invoice (pdf.js layout with column gaps)", () => {
    const result = parse(`
      Lakeside Stationers   TAX INVOICE
      12 MG Road, Pune
      Bill to   Invoice no: INV-2026-1188
      Receiptry Demo Co.   Date: 21 Oct 2026
      Description   Qty   Unit price   Amount
      A4 paper (5 reams)   5   Rs. 250.00   Rs. 1,250.00
      Gel pens (box)   1   Rs. 340.00   Rs. 340.00
      Subtotal   Rs. 1,590.00
      GST 18%   Rs. 286.20
      Total   Rs. 1,876.20
    `);
    assert.equal(result.supplierName.value, "Lakeside Stationers");
    assert.equal(result.documentNumber.value, "INV-2026-1188");
    assert.equal(result.issueDate.value, "2026-10-21");
    assert.equal(result.currencyCode.value, "INR");
    assert.equal(result.subtotalMinor.value, 159_000);
    assert.equal(result.taxMinor.value, 28_620);
    assert.equal(result.totalMinor.value, 187_620);
    // subtotal + tax = total, so the amounts are trusted
    assert.ok(result.totalMinor.confidence >= 0.95);
  });

  it("parses a GST invoice: CGST + SGST, supplier vs buyer GSTIN, label on its own", () => {
    const result = parse(`
      SHREE GANESH TRADERS PVT LTD
      Plot 14, MIDC Industrial Area, Nashik 422010
      GSTIN: 27AAPFU0939F1ZV
      TAX INVOICE
      Invoice No.   SGT/2026/0457
      Invoice Date: 13/10/2026   Due Date: 12/11/2026
      Bill To:
      Receiptry Demo Co.
      GSTIN: 29AABCL1234M1ZF
      Taxable Value   1,05,000.00
      CGST @ 9%   9,450.00
      SGST @ 9%   9,450.00
      Grand Total   ₹ 1,23,900.00
      Amount in words: One lakh twenty three thousand nine hundred only
    `);
    assert.equal(result.supplierName.value, "SHREE GANESH TRADERS PVT LTD");
    assert.equal(result.supplierTaxId.value, "27AAPFU0939F1ZV");
    assert.ok(result.supplierTaxId.confidence >= 0.95);
    assert.equal(result.documentNumber.value, "SGT/2026/0457");
    assert.equal(result.issueDate.value, "2026-10-13"); // not the due date
    assert.equal(result.subtotalMinor.value, 10_500_000);
    assert.equal(result.taxMinor.value, 1_890_000); // CGST + SGST
    assert.equal(result.totalMinor.value, 12_390_000);
    assert.ok(result.totalMinor.confidence >= 0.95);
  });

  it("parses a restaurant receipt read by OCR (confidence follows OCR quality unless verified)", () => {
    const result = parse(
      `
      CHAI POINT CAFE
      Koramangala, Bengaluru 560034
      Bill No: 4521   Dt: 05-11-26
      Masala Chai x2   120.00
      Veg Puff x3   330.00
      Sub Total   450.00
      CGST 2.5%   11.25
      SGST 2.5%   11.25
      Total   ₹ 472.50
      Thank you! Visit again
    `,
      0.9,
    );
    assert.equal(result.supplierName.value, "CHAI POINT CAFE");
    assert.equal(result.documentNumber.value, "4521");
    assert.equal(result.issueDate.value, "2026-11-05");
    assert.equal(result.taxMinor.value, 2_250);
    assert.equal(result.totalMinor.value, 47_250);
    // Unverified fields scale with the OCR line confidence (0.9): never more certain than the text
    assert.ok(result.supplierName.confidence <= 0.9);
    assert.ok(result.documentNumber.confidence <= 0.9);
    // The amounts add up (450 + 11.25 + 11.25 = 472.50), which outweighs OCR doubt
    assert.ok(result.totalMinor.confidence >= 0.9);
  });

  it("trusts verified values even from a shaky OCR line", () => {
    const result = parseInvoiceText(
      [
        { text: "SUNRISE MEDICAL STORES", confidence: 0.94 },
        { text: "GSTIN: 27AAPFU0939F1ZV", confidence: 0.6 }, // checksum passes
        { text: "Sub Total   1,025.00", confidence: 0.7 },
        { text: "CGST 2.5%   25.63", confidence: 0.7 },
        { text: "SGST 2.5%   25.63", confidence: 0.7 },
        { text: "Grand Total   1,076.26", confidence: 0.7 }, // adds up
      ],
      { today: TODAY },
    );
    assert.ok(result.supplierTaxId.confidence >= 0.9);
    assert.ok(result.totalMinor.confidence >= 0.9);
  });

  it("records where each value sits on the page, down to its column", () => {
    const left = { page: 1, x: 0.08, y: 0.13, w: 0.3, h: 0.013 };
    const right = { page: 1, x: 0.6, y: 0.13, w: 0.25, h: 0.013 };
    const totalLine = { page: 1, x: 0.55, y: 0.31, w: 0.34, h: 0.016 };
    const result = parseInvoiceText(
      [
        { text: "Signup Test Traders   Date: 14 Nov 2026", confidence: 1, box: { ...left, w: 0.77 }, cellBoxes: [left, right] },
        { text: "Total   Rs. 12,390.00", confidence: 1, box: totalLine },
      ],
      { today: TODAY },
    );
    assert.deepEqual(result.issueDate.box, right); // only the "Date: …" column
    assert.deepEqual(result.totalMinor.box, totalLine); // label + amount line
    assert.equal(result.taxMinor.box, null); // not found → nothing to highlight
  });

  it("keeps a labelled GSTIN that OCR garbled, flagged for review", () => {
    const result = parse(`
      GREENLEAF ORGANIC STORE
      GSTIN: 07AAACRS5055K1Z29
      Grand Total Rs.   1,076.26
    `);
    assert.equal(result.supplierTaxId.value, "07AAACRS5055K1Z29");
    assert.ok(result.supplierTaxId.confidence < 0.5);
    // "Rs." in a label cell, amount in the next column
    assert.equal(result.currencyCode.value, "INR");
    assert.ok(result.currencyCode.confidence >= 0.85);
  });

  it("reads a German invoice: MwSt as tax, EUR, GmbH, dotted date", () => {
    const result = parse(`
      Bürobedarf Schneider GmbH
      Hauptstrasse 14, 10115 Berlin, Germany
      Invoice No: RE-2026-3391
      Date: 14.10.2026
      Bill To: Demo Traders Pvt Ltd, Ahmedabad
      Ordner A4 breit   20   EUR 69.80
      Subtotal: EUR 160.60
      MwSt 19%: EUR 30.51
      Total: EUR 191.11
    `);
    assert.equal(result.supplierName.value, "Bürobedarf Schneider GmbH");
    assert.ok(result.supplierName.confidence >= 0.8);
    assert.equal(result.currencyCode.value, "EUR");
    assert.equal(result.issueDate.value, "2026-10-14");
    assert.equal(result.taxMinor.value, 3_051);
    assert.ok(result.totalMinor.confidence >= 0.95); // 160.60 + 30.51 = 191.11
  });

  it("reads a Czech invoice: DPH as tax, CZK and Kč, s.r.o.", () => {
    const result = parse(`
      Papírnictví Novák s.r.o.
      Masarykova 22, 602 00 Brno, Czechia
      Invoice No: FV20260871
      Date: 02/11/2026
      Subtotal: CZK 3,762.00
      DPH 21%: CZK 790.02
      Total: CZK 4,552.02
    `);
    assert.equal(result.supplierName.value, "Papírnictví Novák s.r.o.");
    assert.equal(result.currencyCode.value, "CZK");
    assert.equal(result.taxMinor.value, 79_002);
    assert.ok(result.totalMinor.confidence >= 0.95);

    const withSymbol = parse(`
      Kavárna Slavia
      Celkem k úhradě   245,00 Kč
    `);
    assert.equal(withSymbol.currencyCode.value, "CZK");
  });

  it("recognises any ISO currency code printed next to an amount", () => {
    const result = parse(`
      Alpine Office AG
      Zwischensumme   CHF 200.00
      MwSt 8.1%   CHF 16.20
      Gesamtbetrag   CHF 216.20
    `);
    assert.equal(result.currencyCode.value, "CHF");
    assert.equal(result.subtotalMinor.value, 20_000);
    assert.equal(result.totalMinor.value, 21_620);
    assert.ok(result.totalMinor.confidence >= 0.95);
  });

  it("detects other currencies and US-style receipts", () => {
    const result = parse(`
      Blue Bottle Coffee Inc.
      Nov 3, 2026   Receipt #A-20931
      Latte   $5.50
      Croissant   $4.25
      Subtotal   $9.75
      Tax   $0.85
      Total   $10.60
    `);
    assert.equal(result.currencyCode.value, "USD");
    assert.equal(result.documentNumber.value, "A-20931");
    assert.equal(result.issueDate.value, "2026-11-03");
    assert.equal(result.totalMinor.value, 1_060);
  });

  it("flags amounts that don't add up instead of trusting them", () => {
    const result = parse(`
      Metro Cabs Pvt Ltd
      Subtotal   500.00
      GST 5%   25.00
      Total   552.00
    `);
    assert.equal(result.totalMinor.value, 55_200);
    assert.ok(result.totalMinor.confidence < 0.8);
    assert.ok(result.subtotalMinor.confidence < 0.8);
  });

  it("calculates a missing subtotal from total − tax", () => {
    const result = parse(`
      CloudNest Hosting Solutions
      Invoice #: CNH-88210
      IGST 18%   180.00
      Amount Payable   1,180.00
    `);
    assert.equal(result.subtotalMinor.value, 100_000);
    assert.equal(result.subtotalMinor.evidence, "Calculated: total − tax");
  });

  it("falls back to the largest amount, with low confidence, when nothing is labelled", () => {
    const result = parse(`
      Sharma General Store
      Rice 5kg   340.00
      Oil 1L   185.50
      525.50
    `);
    assert.equal(result.totalMinor.value, 52_550);
    assert.ok(result.totalMinor.confidence < 0.5);
  });

  it("ignores dates in the future and leaves unknown fields empty", () => {
    const result = parse(`
      Some Shop
      Date: 01/01/2031
    `);
    assert.equal(result.issueDate.value, null);
    assert.equal(result.issueDate.confidence, 0);
    assert.equal(result.totalMinor.value, null);
    // No currency printed: assumed INR, but flagged (below the 0.8 review threshold)
    assert.equal(result.currencyCode.value, "INR");
    assert.ok(result.currencyCode.confidence < 0.8);
  });
});

// Real OCR output of two supplier-bill photos (the logo, "SUPPLIER DETAILS"
// heading, then the name with its address; subtotal and tax on one line)
const SUPPLIER_BILL_PHOTO = `
  EURO
  SUPPLY CO.
  SUPPLIER DETAILS
  Euro Supply Co. GmbH, 150 Industrial Road,
  Friedrichshain, 10243 Berlin, Germany.
  Item Code                      Description
  SUPPLIER INVOICE / BILL
  INVOICE INFO
  Invoice #:  = 2nd 112         Due Date: 07 Mar 2024
  Date: 15 Mar                        PO #: P0-2024-8891
  CUSTOMER DETAILS
  Client: Siemens Healthineers AG, Siemensstrasse 1,
  1. SRV-001 | IT Consulting Services (20 hrs)                20.00         €150.00         18%                  €3,540.00
  Bank Details
  Euro Supply Co. GmbH
  SUBTOTAL: €14,012.50 | TOTAL TAX (VAT 18%): €2,522.25
  TOTAL DUE (€ / EUR): €16,534.75.
`;

describe("titles and headings around the supplier", () => {
  it("takes the name under a 'Supplier details' heading, without its address", () => {
    const result = parse(SUPPLIER_BILL_PHOTO);
    assert.equal(result.supplierName.value, "Euro Supply Co. GmbH");
    assert.equal(result.supplierName.evidence, "Euro Supply Co. GmbH, 150 Industrial Road,");
    const indian = parse(`
      ALPHA
      SUPPLY CO.
      SUPPLIER DETAILS
      Bharat Electronics Ltd., 789 Industrial Estate,
      Okhla Phase Il, New Delhi, Delhi 110020 |
    `);
    assert.equal(indian.supplierName.value, "Bharat Electronics Ltd.");
  });

  it("reads 'Supplier name:' and keeps commas that are part of the name", () => {
    assert.equal(parse("Supplier Name: Harbour View Cafe, Kochi 682001").supplierName.value, "Harbour View Cafe");
    assert.equal(parse("Sold by: Sharma, Patel & Sons Traders").supplierName.value, "Sharma, Patel & Sons Traders");
  });

  it("skips a title line above the name", () => {
    const result = parse(`
      ORDER SUMMARY
      HARBOUR KITCHEN
      Table 4   Guest 2
      Total   Rs. 940.00
    `);
    assert.equal(result.supplierName.value, "HARBOUR KITCHEN");
    assert.ok(result.supplierName.confidence >= 0.8);
  });

  it("never takes an item row as the supplier", () => {
    const result = parse(`
      TAX INVOICE
      Invoice No: INV-0099
      Description   Qty   Amount
      Consulting services   5   Rs. 6,000.00
      Total: Rs. 7,080.00
    `);
    assert.equal(result.supplierName.value, null);
  });
});

describe("OCR layouts and slips", () => {
  it("splits two labelled amounts printed on one line", () => {
    const result = parse(SUPPLIER_BILL_PHOTO, 0.9);
    assert.equal(result.subtotalMinor.value, 1_401_250);
    assert.equal(result.taxMinor.value, 252_225);
    assert.equal(result.totalMinor.value, 1_653_475);
    // They add up, so they're verified despite the photo
    assert.ok(result.totalMinor.confidence >= 0.9);
    assert.equal(result.taxMinor.evidence, "TOTAL TAX (VAT 18%): €2,522.25");
  });

  it("drops a rupee sign misread as a leading 2 when that makes the totals add up", () => {
    const result = parse(`
      SUBTOTAL: 11,63,038.00 | TOTAL TAX (GST 18%): 22,09,346.84
      TOTAL DUE (INR): 13,72,384.84
    `);
    assert.equal(result.taxMinor.value, 20_934_684);
    assert.ok(result.taxMinor.confidence < 0.8); // repaired: still flagged
    assert.ok(result.totalMinor.confidence >= 0.9);
  });

  it("prefers 'Date: 15 Mar' (year from the page) over a due date", () => {
    const result = parse(SUPPLIER_BILL_PHOTO);
    assert.equal(result.issueDate.value, "2024-03-15");
    assert.ok(result.issueDate.confidence < 0.8);
  });

  it("keeps the whole code in 'Invoice INV-2026-1188'", () => {
    assert.equal(parse("Invoice INV-2026-1188").documentNumber.value, "INV-2026-1188");
  });
});
