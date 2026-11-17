import type { Extractor } from "./extraction.ts";
import { MockExtractor } from "./mock-extractor.ts";
import { OcrExtractor } from "./ocr-extractor.ts";

export { ExtractionError, type ExtractedExpense, type Extractor } from "./extraction.ts";

// The extractor the worker uses:
//   EXTRACTOR=ocr  (default) open-source OCR + invoice parser, runs on the server
//   EXTRACTOR=mock synthetic data, for offline development and failure testing
export const extractorName = process.env.EXTRACTOR?.trim().toLowerCase() === "mock" ? "mock" : "ocr";
export const extractor: Extractor = extractorName === "mock" ? new MockExtractor() : new OcrExtractor();
