import { ExtractionError, type ExtractedExpense, type ExtractionInput, type Extractor } from "./extraction.ts";
import { readDocumentText } from "./ocr/read-document.ts";
import { parseInvoiceText, type ParsedInvoice } from "./ocr/invoice-parser.ts";

// Open-source extraction, entirely on the API server:
//   pdf.js (text inside digital PDFs) / Tesseract OCR (photos, scans)
//   → rule-based invoice parser (labels, GSTIN checksum, dates, amounts,
//     subtotal + tax = total check) → fields with per-field confidence.
// Whatever it can't read stays empty for the reviewer.

/** Below this many characters there is nothing to parse (blank page, photo of a wall…). */
const MIN_TEXT_CHARS = 15;

export class OcrExtractor implements Extractor {
  async extract({ data, contentType }: ExtractionInput): Promise<ExtractedExpense> {
    const startedAt = Date.now();
    const text = await readDocumentText(data, contentType);

    const characters = text.lines.reduce((sum, line) => sum + line.text.replace(/\s/g, "").length, 0);
    if (characters < MIN_TEXT_CHARS) throw new ExtractionError("NO_TEXT_FOUND", { retryable: false });

    const parsed = parseInvoiceText(text.lines);
    const keys = Object.keys(parsed) as (keyof ParsedInvoice)[];
    const averageLineConfidence =
      text.lines.reduce((sum, line) => sum + line.confidence, 0) / Math.max(1, text.lines.length);

    return {
      supplierName: parsed.supplierName.value,
      supplierTaxId: parsed.supplierTaxId.value,
      documentNumber: parsed.documentNumber.value,
      issueDate: parsed.issueDate.value,
      currencyCode: parsed.currencyCode.value,
      subtotalMinor: parsed.subtotalMinor.value,
      taxMinor: parsed.taxMinor.value,
      totalMinor: parsed.totalMinor.value,
      confidenceByField: Object.fromEntries(keys.map((key) => [key, parsed[key].confidence])),
      extractionPayload: {
        source: text.source, // pdf-text | pdf-ocr | image-ocr
        engine: text.source === "pdf-text" ? "pdf.js" : "tesseract.js",
        pages: text.pages,
        lineCount: text.lines.length,
        averageLineConfidence: Math.round(averageLineConfidence * 100) / 100,
        fieldsFound: keys.filter((key) => parsed[key].value !== null).length,
        fieldsTotal: keys.length,
        durationMs: Date.now() - startedAt,
        // Which line each value came from: lets a developer see why a field was misread
        evidence: Object.fromEntries(keys.map((key) => [key, parsed[key].evidence])),
        // Where on the page each value was read (fractions of the page): drives
        // the click-a-field-to-see-its-source highlight on the review screen
        regions: Object.fromEntries(
          keys.flatMap((key) => {
            const box = parsed[key].box;
            if (!box || parsed[key].value === null) return [];
            const r = (n: number) => Math.round(n * 10_000) / 10_000;
            return [[key, { page: box.page, x: r(box.x), y: r(box.y), w: r(box.w), h: r(box.h) }]];
          }),
        ),
      },
    };
  }
}
