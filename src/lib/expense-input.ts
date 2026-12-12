// Parsing the review form's edited expense fields (pure). Each helper throws
// an Error whose message is safe to show to the reviewer.

export const EDITABLE_EXPENSE_FIELDS = [
  "supplierName",
  "supplierTaxId",
  "documentNumber",
  "issueDate",
  "currencyCode",
  "subtotalMinor",
  "taxMinor",
  "totalMinor",
] as const;

export type EditableExpenseField = (typeof EDITABLE_EXPENSE_FIELDS)[number];

export function parseNullableText(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === "") return null;

  if (typeof value !== "string") {
    throw new Error(`${field} must be text or null.`);
  }

  const normalized = value.trim();

  if (normalized.length > maxLength) {
    throw new Error(`${field} must be at most ${maxLength} characters.`);
  }

  return normalized || null;
}

export function parseNullableMinor(value: unknown, field: string): number | null {
  if (value === null || value === "") return null;

  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value)
  ) {
    throw new Error(`${field} must be an integer minor-unit amount or null.`);
  }

  return value;
}

export function parseNullableDate(value: unknown): Date | null {
  if (value === null || value === "") return null;

  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    throw new Error("Issue date must use YYYY-MM-DD format or be null.");
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error("Issue date is invalid.");
  }

  return date;
}
