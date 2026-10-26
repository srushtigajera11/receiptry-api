// Contract every extraction provider implements (mock today; Google Document
// AI, Textract, … later). The worker only talks to this interface.

export interface ExtractedExpense {
  supplierName: string;
  documentNumber: string | null;
  issueDate: string; // YYYY-MM-DD
  currencyCode: string;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
  extractionPayload: Record<string, unknown>;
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
