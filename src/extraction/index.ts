import type { Extractor } from "./extraction.ts";
import { MockExtractor } from "./mock-extractor.ts";

export { ExtractionError, type ExtractedExpense, type Extractor } from "./extraction.ts";

// The extractor the worker uses. Swap in a real provider here later.
export const extractor: Extractor = new MockExtractor();
