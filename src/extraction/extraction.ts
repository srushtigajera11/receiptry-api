// Contract every extraction provider implements (open-source OCR by default,
// the mock for tests/offline work; any other engine can plug in here). The
// worker only talks to this interface.
//
// Every field may be null: a real document can be partly unreadable. Missing
// fields are left for the reviewer, and approval stays blocked until the
// required ones are filled in (see lib/validation.ts).
export interface ExtractedExpense {
  supplierName: string | null;
  supplierTaxId: string | null; // e.g. Indian GSTIN
  documentNumber: string | null;
  issueDate: string | null; // YYYY-MM-DD
  currencyCode: string | null;
  subtotalMinor: number | null;
  taxMinor: number | null;
  totalMinor: number | null;
  /** Internal details for debugging (engine, evidence lines). Never sent to the browser. */
  extractionPayload: Record<string, unknown>;
  /** 0–1 per field; 0 means "not found". */
  confidenceByField: Record<string, number>;
}

// The file is passed as bytes (read through the StorageAdapter), not as a disk
// path, so extractors keep working when storage moves to S3/object storage.
export interface ExtractionInput {
  data: Buffer;
  contentType: string;
  originalFilename: string;
}

export interface Extractor {
  extract(input: ExtractionInput): Promise<ExtractedExpense>;
}

// A failure with a safe, stable code. The code is stored as the document's
// failure_code and shown in the UI, so it must never contain provider details.
// `retryable: false` tells the worker not to spend more attempts on it.
export class ExtractionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, options: { retryable?: boolean; message?: string } = {}) {
    super(options.message ?? code);
    this.name = "ExtractionError";
    this.code = code;
    this.retryable = options.retryable ?? true;
  }
}
