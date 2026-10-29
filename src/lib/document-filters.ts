import { DocumentStatus, type Prisma } from "@prisma/client";

// Search/filter query parameters shared by GET /api/documents and the CSV
// export, so both always select exactly the same records.
//
//   search     text, ≤ 255 chars — supplier, file name or document number (case-insensitive)
//   status     one of DocumentStatus (list only; the export is always "approved")
//   dateFrom   YYYY-MM-DD, issue date ≥ (inclusive)
//   dateTo     YYYY-MM-DD, issue date ≤ (inclusive)
//   minAmount  total ≥, major units with ≤ 2 decimals ("1500" or "1500.50")
//   maxAmount  total ≤, same format

export type DocumentFilters = {
  search?: string;
  status?: DocumentStatus;
  dateFrom?: Date;
  dateTo?: Date;
  minAmount?: number; // minor units
  maxAmount?: number; // minor units
};

export class FilterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const DOCUMENT_STATUSES = Object.values(DocumentStatus);
const DAY_MS = 24 * 60 * 60 * 1000;

function parseDateParam(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === "") return undefined;

  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new FilterError("INVALID_DATE", `${field} must use YYYY-MM-DD format.`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new FilterError("INVALID_DATE", `${field} is invalid.`);
  }
  return date;
}

// Amounts are entered in major units. Two decimals covers INR/USD/EUR; all
// demo data is INR. (A per-currency filter would be needed for 0/3-decimal currencies.)
function parseAmountParam(value: unknown, field: string): number | undefined {
  if (value === undefined || value === "") return undefined;

  if (typeof value !== "string" || !/^\d{1,12}(?:\.\d{1,2})?$/.test(value)) {
    throw new FilterError("INVALID_AMOUNT", `${field} must be a non-negative amount with at most 2 decimal places.`);
  }
  const [whole = "0", fraction = ""] = value.split(".");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) {
    throw new FilterError("INVALID_AMOUNT", `${field} is outside the supported amount range.`);
  }
  return minor;
}

// Throws FilterError for invalid input (→ 400 with its code and message).
export function parseDocumentFilters(query: Record<string, unknown>): DocumentFilters {
  const filters: DocumentFilters = {};

  const search = query.search;
  if (search !== undefined && search !== "") {
    if (typeof search !== "string" || search.trim().length > 255) {
      throw new FilterError("INVALID_SEARCH", "search must be text with at most 255 characters.");
    }
    if (search.trim()) filters.search = search.trim();
  }

  const status = query.status;
  if (status !== undefined && status !== "") {
    if (typeof status !== "string" || !DOCUMENT_STATUSES.includes(status as DocumentStatus)) {
      throw new FilterError("INVALID_STATUS", `status must be one of: ${DOCUMENT_STATUSES.join(", ")}`);
    }
    filters.status = status as DocumentStatus;
  }

  const dateFrom = parseDateParam(query.dateFrom, "dateFrom");
  const dateTo = parseDateParam(query.dateTo, "dateTo");
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new FilterError("INVALID_DATE_RANGE", "dateFrom must not be later than dateTo.");
  }
  if (dateFrom) filters.dateFrom = dateFrom;
  if (dateTo) filters.dateTo = dateTo;

  const minAmount = parseAmountParam(query.minAmount, "minAmount");
  const maxAmount = parseAmountParam(query.maxAmount, "maxAmount");
  if (minAmount !== undefined && maxAmount !== undefined && minAmount > maxAmount) {
    throw new FilterError("INVALID_AMOUNT_RANGE", "minAmount must not exceed maxAmount.");
  }
  if (minAmount !== undefined) filters.minAmount = minAmount;
  if (maxAmount !== undefined) filters.maxAmount = maxAmount;

  return filters;
}

// Prisma `where` for documents of one organization matching the filters.
// `status` is applied only when `includeStatus` is true, so the list can
// compute per-status tab counts for the same search.
export function buildDocumentWhere(
  organizationId: string,
  filters: DocumentFilters,
  { includeStatus = true }: { includeStatus?: boolean } = {},
): Prisma.DocumentWhereInput {
  // Tenant boundary (FR-8): every query is scoped to the session's org
  const and: Prisma.DocumentWhereInput[] = [{ organizationId }];

  if (includeStatus && filters.status) and.push({ status: filters.status });

  if (filters.search) {
    // Prisma passes `contains` to SQL LIKE without escaping, so "%" or "_"
    // would act as wildcards (searching "%" matched every document)
    const escaped = filters.search.replace(/[\\%_]/g, "\\$&");
    const contains = { contains: escaped, mode: "insensitive" as const };
    and.push({
      OR: [
        { originalFilename: contains },
        { expense: { is: { supplierName: contains } } },
        { expense: { is: { documentNumber: contains } } },
      ],
    });
  }

  const expense: Prisma.ExpenseRecordWhereInput = {};
  if (filters.dateFrom || filters.dateTo) {
    expense.issueDate = {
      ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
      // dateTo is inclusive: everything before the next day
      ...(filters.dateTo ? { lt: new Date(filters.dateTo.getTime() + DAY_MS) } : {}),
    };
  }
  if (filters.minAmount !== undefined || filters.maxAmount !== undefined) {
    expense.totalMinor = {
      ...(filters.minAmount !== undefined ? { gte: filters.minAmount } : {}),
      ...(filters.maxAmount !== undefined ? { lte: filters.maxAmount } : {}),
    };
  }
  if (Object.keys(expense).length > 0) and.push({ expense: { is: expense } });

  return { AND: and };
}

export function hasActiveFilters(filters: DocumentFilters) {
  return Boolean(
    filters.search || filters.dateFrom || filters.dateTo || filters.minAmount !== undefined || filters.maxAmount !== undefined,
  );
}
