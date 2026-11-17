import { createHash } from "node:crypto";
import { ExtractionError, type ExtractedExpense, type ExtractionInput, type Extractor } from "./extraction.ts";

// Synthetic suppliers so different uploads don't all look identical.
const SAMPLE_SUPPLIERS = [
  { supplierName: "Demo Office Supplies", prefix: "INV-DOS", taxRate: 0.18 },
  { supplierName: "Metro Cabs Pvt Ltd", prefix: "MC", taxRate: 0.05 },
  { supplierName: "CloudNest Hosting", prefix: "CNH", taxRate: 0.18 },
  { supplierName: "Chai Point Café", prefix: null, taxRate: 0.05 },
];

// Development stand-in for a real OCR/extraction provider. Results are
// deterministic per file (same bytes → same fields), so retries are stable.
// Test hooks — put these words in the uploaded file's name:
//   "force-failure"  → fails on every attempt (retryable, so BullMQ retries it)
//   "unreadable"     → fails immediately without retries
export class MockExtractor implements Extractor {
  async extract({ data, originalFilename }: ExtractionInput): Promise<ExtractedExpense> {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const name = originalFilename.toLowerCase();
    if (name.includes("force-failure")) {
      throw new ExtractionError("MOCK_EXTRACTION_FAILURE");
    }
    if (name.includes("unreadable")) {
      throw new ExtractionError("DOCUMENT_UNREADABLE", { retryable: false });
    }

    const hash = createHash("sha256").update(data).digest();
    const supplier = SAMPLE_SUPPLIERS[hash[0]! % SAMPLE_SUPPLIERS.length]!;
    const subtotalMinor = 50_000 + (hash.readUInt16BE(1) % 400) * 500; // ₹500.00 – ₹2,495.00
    const taxMinor = Math.round(subtotalMinor * supplier.taxRate);
    const day = 1 + (hash[3]! % 20);

    return {
      supplierName: supplier.supplierName,
      supplierTaxId: null,
      documentNumber: supplier.prefix ? `${supplier.prefix}-${hash.readUInt16BE(4)}` : null,
      issueDate: `2026-10-${String(day).padStart(2, "0")}`,
      currencyCode: "INR",
      subtotalMinor,
      taxMinor,
      totalMinor: subtotalMinor + taxMinor,
      extractionPayload: {
        source: "mock",
        message: "Synthetic data for development",
      },
      confidenceByField: {
        supplierName: 0.98,
        documentNumber: supplier.prefix ? 0.95 : 0,
        issueDate: 0.97,
        subtotalMinor: 0.99,
        taxMinor: 0.96,
        totalMinor: 0.99,
      },
    };
  }
}
