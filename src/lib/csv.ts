// CSV helpers for exports (spec FR-7, §13).

// Spreadsheet apps execute cells that start with these characters as formulas
// (e.g. `=HYPERLINK(...)`, `+cmd|...`). Prefixing an apostrophe makes Excel,
// Sheets and LibreOffice treat the cell as plain text.
const FORMULA_TRIGGERS = /^[=+\-@\t\r]/;

/** A text cell: neutralise formulas, then quote per RFC 4180 when needed. */
export function csvText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const safe = FORMULA_TRIGGERS.test(value) ? `'${value}` : value;
  return quote(safe);
}

/**
 * A number cell we generated ourselves (amounts). Not formula-prefixed, so a
 * negative amount stays a number in the spreadsheet; still quoted defensively.
 */
export function csvNumber(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  return quote(value);
}

function quote(value: string): string {
  // RFC 4180: wrap in quotes if it contains a quote, comma or line break; double inner quotes
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** One CSV record. RFC 4180 line ending is CRLF. */
export function csvRow(cells: string[]): string {
  return `${cells.join(",")}\r\n`;
}

/** UTF-8 byte-order mark so Excel opens UTF-8 files (₹, é, …) correctly. */
export const UTF8_BOM = "﻿";
