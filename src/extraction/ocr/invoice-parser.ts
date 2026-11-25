// Rule-based invoice/receipt parser: lines of text → expense fields, each with
// a 0–1 confidence and the line it came from.
//
// No machine learning: labels ("Invoice no", "Grand total", "CGST"), formats
// (Indian GSTIN with its checksum, day-first dates, 1,25,000.00 amounts) and
// a final arithmetic check (subtotal + tax = total). It is deliberately
// honest: anything it isn't sure about gets a low score, so the review screen
// flags it instead of passing a guess off as fact.
//
// Pure functions only (no I/O), so every rule is unit-tested.

import type { TextLine } from "./read-document.ts";
import { unionBox, type SourceBox } from "./geometry.ts";
import { isValidGstin } from "../../lib/gstin.ts";

export { isValidGstin };

/** box: where on the page the value was read (null when not found or calculated). */
export type ParsedField<T> = { value: T | null; confidence: number; evidence: string | null; box: SourceBox | null };

export type ParsedInvoice = {
  supplierName: ParsedField<string>;
  supplierTaxId: ParsedField<string>;
  documentNumber: ParsedField<string>;
  issueDate: ParsedField<string>; // YYYY-MM-DD
  currencyCode: ParsedField<string>;
  subtotalMinor: ParsedField<number>;
  taxMinor: ParsedField<number>;
  totalMinor: ParsedField<number>;
};

type Line = {
  index: number;
  text: string;
  cells: string[];
  lower: string;
  confidence: number;
  box: SourceBox | null;
  /** Per-column boxes, aligned with `cells` (null when unknown). */
  cellBoxes: SourceBox[] | null;
};

const NOT_FOUND = { value: null, confidence: 0, evidence: null, box: null };

export function parseInvoiceText(textLines: TextLine[], options: { today?: Date } = {}): ParsedInvoice {
  const lines: Line[] = textLines
    .map((line) => ({ ...line, text: normalize(line.text) }))
    .filter((line) => line.text !== "")
    .map((line, index) => ({
      index,
      text: line.text,
      // Three or more spaces = a column break (rebuilt by the PDF reader / OCR);
      // " | " separates two values printed on one line ("Subtotal: 100 | Tax: 18")
      cells: line.text.split(/\s{3,}|\s+\|\s+/).map((cell) => cell.trim()).filter(Boolean),
      lower: line.text.toLowerCase(),
      confidence: line.confidence,
      box: line.box ?? null,
      cellBoxes: line.cellBoxes ?? null,
    }))
    // Column boxes are only usable when they match the parser's columns
    .map((line) => ({ ...line, cellBoxes: line.cellBoxes?.length === line.cells.length ? line.cellBoxes : null }));

  const customerLines = findCustomerBlock(lines);
  const amounts = findAmounts(lines);

  return {
    supplierName: findSupplier(lines, customerLines),
    supplierTaxId: findGstin(lines, customerLines),
    documentNumber: findDocumentNumber(lines),
    issueDate: findIssueDate(lines, options.today ?? new Date()),
    currencyCode: findCurrency(lines),
    ...amounts,
  };
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function normalize(text: string) {
  return text
    .replace(/[–—−]/g, "-") // dashes and minus signs
    .replace(/[‘’]/g, "'")
    .replace(/\t/g, "   ")
    .replace(/[^\S\n]+$/g, "")
    .trim();
}

// The box is the value's column when known (so "Date: 20 Nov" doesn't also
// highlight "Bill to" sharing the line), else the whole line.
function boxFor(line: Line, cell?: number): SourceBox | null {
  return (cell !== undefined && line.cellBoxes?.[cell]) || line.box;
}

function evidenceFor(line: Line, cell?: number): string {
  return ((cell !== undefined && line.cellBoxes && line.cells[cell]) || line.text).slice(0, 200);
}

function field<T>(value: T, parserConfidence: number, line: Line, cell?: number): ParsedField<T> {
  return { value, confidence: round(parserConfidence * line.confidence), evidence: evidenceFor(line, cell), box: boxFor(line, cell) };
}

// For values confirmed by an independent check (GSTIN checksum, subtotal + tax
// = total): a shaky OCR line can't have produced them by accident, so the
// OCR score lowers them only a little.
function verifiedField<T>(value: T, parserConfidence: number, line: Line, cell?: number): ParsedField<T> {
  return {
    value,
    confidence: round(Math.max(parserConfidence * line.confidence, parserConfidence - 0.07)),
    evidence: evidenceFor(line, cell),
    box: boxFor(line, cell),
  };
}

function round(value: number) {
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

// Lines that describe the customer (Bill to / Ship to / Buyer …): their name
// and GSTIN belong to the customer, not the supplier.
function findCustomerBlock(lines: Line[]): Set<number> {
  const customer = new Set<number>();
  const label = /\b(bill(?:ed)?\s*to|ship(?:ped)?\s*to|deliver(?:y|ed)?\s*to|customer|buyer|consignee|sold\s*to|recipient|client)\b/i;
  for (const line of lines) {
    const cellIndex = line.cells.findIndex((cell) => label.test(cell));
    if (cellIndex === -1) continue;
    customer.add(line.index);
    // The next few lines of the same block (until an obvious new section)
    for (let offset = 1; offset <= 3; offset++) {
      const next = lines[line.index + offset];
      if (!next || /\b(invoice|description|qty|quantity|item|particulars|hsn)\b/i.test(next.cells[0] ?? "")) break;
      customer.add(next.index);
    }
  }
  return customer;
}

// ---------------------------------------------------------------------------
// Amounts: total, subtotal, tax
// ---------------------------------------------------------------------------

/** Money values in a line, left to right, in minor units (paise/cents). */
export function parseAmounts(text: string): number[] {
  const cleaned = text
    .replace(/\b\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b/g, " ") // dates
    .replace(/\(?\b\d+(?:\.\d+)?\s*%\)?/g, " ") // rates like 18% / (9.00 %)
    .replace(/(\d)[oO](?=\d|[.,]\d)/g, "$10") // OCR: O read instead of 0 inside numbers
    .replace(/(\d),\s+(?=\d{2,3}\b)/g, "$1,"); // OCR: "1, 250.00"

  const pattern = /(?<![\w.,\/-])(-)?\s?(?:₹|rs\.?|inr|\$|€|£)?\s?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{1,2}|\d+)(?![\w,]|\.\d)/gi;
  const values: number[] = [];
  for (const match of cleaned.matchAll(pattern)) {
    const digits = match[2]!.replace(/,/g, "");
    const [whole, fraction = ""] = digits.split(".");
    if (whole!.length > 10) continue; // phone numbers, account numbers
    values.push(Number(whole) * 100 + Number(fraction.padEnd(2, "0")));
  }
  return values;
}

const TOTAL_LABELS: { pattern: RegExp; score: number }[] = [
  { pattern: /\bgrand\s*total\b/, score: 1 },
  { pattern: /\b(total\s*)?amount\s*(payable|due)\b|\bnet\s*payable\b|\btotal\s*payable\b|\bbalance\s*due\b|\btotal\s*due\b/, score: 0.97 },
  { pattern: /\binvoice\s*(total|amount|value)\b|\btotal\s*(invoice\s*)?(amount|value)\b|\bbill\s*amount\b/, score: 0.95 },
  // German, Czech, French, Spanish, Dutch "amount to pay"
  { pattern: /\b(gesamtbetrag|rechnungsbetrag|endbetrag|zahlbetrag|bruttobetrag)\b|\bk\s*úhradě\b|\bcelkem\s*k\s*úhradě\b|\btotal\s*ttc\b|\bmontant\s*total\b|\bimporte\s*total\b|\btotal\s*a\s*pagar\b|\btotaal\b/, score: 0.95 },
  { pattern: /\bnet\s*amount\b|\bnet\s*total\b/, score: 0.85 },
  { pattern: /\btotal\b|\bgesamt\b|\bsumme\b|\bcelkem\b/, score: 0.8 },
];
const NOT_A_TOTAL = /\bsub\s*-?\s*total\b|\btotal\s*ht\b|\bzwischensumme\b|\bnetto|\bmezisou|\bzáklad|\bbase\s*imponible\b|\btotal\s*(tax|gst|vat|cgst|sgst|igst|qty|quantity|items?|discount|savings?|weight|pcs|units?|taxable)\b|\btaxable\b|\bin\s*words\b|\bbefore\s*tax\b/;
const SUBTOTAL_LABELS =
  /\bsub\s*-?\s*total\b|\btaxable\s*(value|amount|total)\b|\btotal\s*taxable\b|\b(amount|total)\s*before\s*tax\b|\bnet\s*value\b|\bzwischensumme\b|\bnetto(betrag|summe)?\b|\bmezisou|\bzáklad\s*(daně)?|\bzaklad\s*dane\b|\btotal\s*ht\b|\bmontant\s*ht\b|\bbase\s*imponible\b|\bsubtotaal\b/;
const TOTAL_TAX_LABELS = /\btotal\s*(tax|gst|vat)(\s*amount)?\b|\b(tax|gst|vat)\s*amount\b|\btotal\s*taxes\b/;
const TAX_COMPONENT = /\b(cgst|sgst|igst|utgst|cess)\b/;
// GST/VAT names: English, German (MwSt/USt), Czech (DPH), French (TVA), Spanish/Italian (IVA), Dutch (BTW), Nordic, Indonesian
const GENERIC_TAX = /\b(gst|vat|tax|taxes|service\s*tax|sales\s*tax|mwst|ust|umsatzsteuer|mehrwertsteuer|dph|tva|iva|btw|moms|mva|alv|igv|ppn)\b/;
const NOT_A_TAX = /\bgstin\b|\bgst\s*(no|number|reg)|\btax\s*(invoice|id|no|number|registration)\b|\btaxable\b|\bincl(usive|\.)?\s*(of\s*)?(all\s*)?tax/;

// A label and the amounts after it on the same line: "Total   Rs. 7,080.00" is
// one group, "Subtotal: 100 | Tax: 18" is two (each label keeps its own amount).
type Group = { line: Line; start: number; end: number; text: string; lower: string; last: boolean };

const CURRENCY_WORDS = /\b(rs|inr|eur|usd|gbp|aed|sgd|chf)\b\.?/gi;

function groupsOf(line: Line): Group[] {
  const groups: Group[] = [];
  line.cells.forEach((cell, index) => {
    const hasWords = /\p{L}{2,}/u.test(cell.replace(CURRENCY_WORDS, ""));
    const current = groups.at(-1);
    if (current && !hasWords) {
      current.end = index;
      current.text += `   ${cell}`;
    } else {
      groups.push({ line, start: index, end: index, text: cell, lower: "", last: false });
    }
  });
  if (groups.length === 0) groups.push({ line, start: 0, end: 0, text: line.text, lower: "", last: false });
  for (const group of groups) group.lower = group.text.toLowerCase();
  groups.at(-1)!.last = true;
  return groups;
}

type FoundAmount = { value: number; line: Line; evidence: string; box: SourceBox | null };

function groupBox(group: Group): SourceBox | null {
  const { line, start, end } = group;
  if (start === 0 && end === line.cells.length - 1) return line.box;
  const boxes = line.cellBoxes?.slice(start, end + 1);
  return (boxes && unionBox(boxes)) ?? line.box;
}

// The value of a label is the last amount in its group (amounts are
// right-aligned). A label alone at the end of its line takes the amount from
// the next line, if that line is just a money amount.
function amountFor(lines: Line[], group: Group): FoundAmount | null {
  const own = parseAmounts(group.text);
  if (own.length > 0) return { value: own.at(-1)!, line: group.line, evidence: group.text.slice(0, 200), box: groupBox(group) };
  if (!group.last) return null;
  const next = lines[group.line.index + 1];
  if (next && /^[^a-z]*$/i.test(next.text.replace(CURRENCY_WORDS, "")) && /[.,]\d{2}\b|[₹$€£]/.test(next.text)) {
    const values = parseAmounts(next.text);
    if (values.length > 0) return { value: values.at(-1)!, line: next, evidence: next.text.slice(0, 200), box: next.box };
  }
  return null;
}

function amountField(found: FoundAmount, parserConfidence: number, verified = false): ParsedField<number> {
  const scaled = parserConfidence * found.line.confidence;
  const confidence = verified ? Math.max(scaled, parserConfidence - 0.07) : scaled;
  return { value: found.value, confidence: round(confidence), evidence: found.evidence, box: found.box };
}

// OCR often reads the rupee sign as a leading "2" or "7" (₹2,09,346 → 22,09,346).
// When the totals don't add up, try dropping such a digit: if exactly one
// combination makes subtotal + tax = total, that's what the page says.
function repairLeadingDigit(subtotal: number, tax: number, total: number): [number, number, number] | null {
  const options = (value: number) => {
    const digits = String(value);
    return /^[27]\d{4,}$/.test(digits) ? [value, Number(digits.slice(1))] : [value];
  };
  const matches: [number, number, number][] = [];
  for (const s of options(subtotal))
    for (const t of options(tax))
      for (const g of options(total))
        if ((s !== subtotal || t !== tax || g !== total) && Math.abs(s + t - g) <= 1) matches.push([s, t, g]);
  return matches.length === 1 ? matches[0]! : null;
}

function findAmounts(lines: Line[]) {
  const groups = lines.flatMap(groupsOf);
  const key = (group: Group) => `${group.line.index}:${group.start}`;

  // --- Total: best label; ties go to the larger value (grand total ≥ any partial)
  let total: (FoundAmount & { score: number; key: string }) | null = null;
  for (const group of groups) {
    if (NOT_A_TOTAL.test(group.lower) && !/\bgrand\s*total\b/.test(group.lower)) continue;
    const label = TOTAL_LABELS.find(({ pattern }) => pattern.test(group.lower));
    if (!label) continue;
    const found = amountFor(lines, group);
    if (!found || found.value <= 0) continue;
    if (!total || label.score > total.score || (label.score === total.score && found.value > total.value)) {
      total = { ...found, score: label.score, key: key(group) };
    }
  }

  // --- Subtotal
  let subtotal: (FoundAmount & { key: string }) | null = null;
  for (const group of groups) {
    if (!SUBTOTAL_LABELS.test(group.lower)) continue;
    const found = amountFor(lines, group);
    if (found) {
      subtotal = { ...found, key: key(group) };
      break;
    }
  }

  // --- Tax: an explicit "Total tax" wins; else add CGST + SGST + IGST + cess; else generic "GST 18%" lines
  let tax: (FoundAmount & { parts?: FoundAmount[] }) | null = null;
  const used = new Set([total?.key, subtotal?.key]);
  for (const group of groups) {
    if (used.has(key(group)) || !TOTAL_TAX_LABELS.test(group.lower) || NOT_A_TAX.test(group.lower)) continue;
    const found = amountFor(lines, group);
    if (found) {
      tax = found;
      break;
    }
  }
  if (!tax) {
    for (const matcher of [TAX_COMPONENT, GENERIC_TAX]) {
      let sum = 0;
      const parts: FoundAmount[] = [];
      for (const group of groups) {
        if (used.has(key(group)) || !matcher.test(group.lower) || NOT_A_TAX.test(group.lower)) continue;
        if (TOTAL_LABELS.some(({ pattern }) => pattern.test(group.lower)) && !TOTAL_TAX_LABELS.test(group.lower)) continue;
        const found = amountFor(lines, group);
        if (!found) continue;
        sum += found.value;
        parts.push(found);
      }
      if (parts.length > 0) {
        tax = { ...parts[0]!, value: sum, parts };
        break;
      }
    }
  }

  // A tax added up from several lines (CGST + SGST) highlights all of them
  const withTaxParts = (parsed: ParsedField<number>): ParsedField<number> => {
    const parts = tax?.parts ?? [];
    const boxes = parts.map((part) => part.box).filter((box): box is SourceBox => box !== null);
    if (parts.length < 2 || boxes.length !== parts.length || boxes.some((box) => box.page !== boxes[0]!.page)) return parsed;
    return { ...parsed, evidence: parts.map((part) => part.evidence).join(" + ").slice(0, 200), box: unionBox(boxes) ?? parsed.box };
  };

  // --- Reconcile: arithmetic is the strongest evidence we have
  let totalField: ParsedField<number> = total ? amountField(total, total.score * 0.92) : NOT_FOUND;
  let subtotalField: ParsedField<number> = subtotal ? amountField(subtotal, 0.85) : NOT_FOUND;
  let taxField: ParsedField<number> = tax ? amountField(tax, 0.8) : NOT_FOUND;

  if (total && subtotal && tax) {
    const addsUp = Math.abs(subtotal.value + tax.value - total.value) <= 1;
    const repaired = addsUp ? null : repairLeadingDigit(subtotal.value, tax.value, total.value);
    if (addsUp) {
      totalField = amountField(total, 0.99, true);
      subtotalField = amountField(subtotal, 0.97, true);
      taxField = amountField(tax, 0.97, true);
    } else if (repaired) {
      // Adds up once a misread currency sign is dropped. The values that were
      // read as printed count as verified; a repaired one stays flagged for a look.
      const [s, t, g] = repaired;
      totalField = g === total.value ? amountField(total, 0.97, true) : amountField({ ...total, value: g }, 0.7);
      subtotalField = s === subtotal.value ? amountField(subtotal, 0.95, true) : amountField({ ...subtotal, value: s }, 0.7);
      taxField = t === tax.value ? amountField(tax, 0.95, true) : amountField({ ...tax, value: t }, 0.7);
    } else {
      // Something was misread: keep the values, but flag all three
      totalField = amountField(total, 0.6);
      subtotalField = amountField(subtotal, 0.55);
      taxField = amountField(tax, 0.55);
    }
  } else if (total && tax && !subtotal && tax.value < total.value) {
    subtotalField = { value: total.value - tax.value, confidence: round(0.7 * total.line.confidence), evidence: "Calculated: total − tax", box: null };
  } else if (total && subtotal && !tax && subtotal.value <= total.value) {
    taxField = { value: total.value - subtotal.value, confidence: round(0.7 * total.line.confidence), evidence: "Calculated: total − subtotal", box: null };
  } else if (!total && subtotal && tax) {
    totalField = { value: subtotal.value + tax.value, confidence: round(0.65 * subtotal.line.confidence), evidence: "Calculated: subtotal + tax", box: null };
  }

  // --- No total label at all (small shop receipts): the largest amount is a weak guess
  if (totalField.value === null) {
    let largest: { value: number; line: Line } | null = null;
    for (const line of lines) {
      if (/\b(phone|ph|tel|mobile|gstin|fssai|pin|a\/c|account|ifsc|cin|pan)\b/i.test(line.lower)) continue;
      for (const value of parseAmounts(line.text)) {
        if (value % 100 !== 0 || /[.,]\d{2}\b/.test(line.text)) {
          if (!largest || value > largest.value) largest = { value, line };
        }
      }
    }
    if (largest) totalField = field(largest.value, 0.45, largest.line);
  }

  return { totalMinor: totalField, subtotalMinor: subtotalField, taxMinor: taxField.value === null ? taxField : withTaxParts(taxField) };
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

/** Dates in a line as YYYY-MM-DD. Numeric dates are read day-first (India/UK) unless that's impossible. */
export function parseDates(text: string): { iso: string; ambiguous: boolean }[] {
  const results: { iso: string; ambiguous: boolean; at: number }[] = [];
  const push = (at: number, year: number, month: number, day: number, ambiguous = false) => {
    if (year < 100) year += 2000;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return;
    if (year < 2000 || year > 2100) return;
    results.push({ at, iso: date.toISOString().slice(0, 10), ambiguous });
  };

  for (const m of text.matchAll(/\b(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})\b/g)) push(m.index, +m[1]!, +m[2]!, +m[3]!);
  for (const m of text.matchAll(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})\b/g)) {
    const first = +m[1]!;
    const second = +m[2]!;
    if (second > 12 && first <= 12) push(m.index, +m[3]!, first, second); // only valid month-first
    else push(m.index, +m[3]!, second, first, first <= 12 && second <= 12 && first !== second);
  }
  const month = "(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?";
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/.,]*${month}[\\s\\-\\/.,']*(\\d{4}|\\d{2})\\b`, "gi"))) {
    push(m.index, +m[3]!, MONTHS[m[2]!.toLowerCase()]!, +m[1]!);
  }
  for (const m of text.matchAll(new RegExp(`\\b${month}[\\s\\-.]*(\\d{1,2})(?:st|nd|rd|th)?,?[\\s\\-]*(\\d{4})\\b`, "gi"))) {
    push(m.index, +m[3]!, MONTHS[m[1]!.toLowerCase()]!, +m[2]!);
  }
  return results.sort((a, b) => a.at - b.at).map(({ iso, ambiguous }) => ({ iso, ambiguous }));
}

function findIssueDate(lines: Line[], today: Date): ParsedField<string> {
  const latestAllowed = new Date(today.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let best: { iso: string; score: number; line: Line; cell: number } | null = null;
  // Year printed elsewhere on the page, for a "Date: 15 Mar" whose year OCR lost
  const pageYear = lines.flatMap((line) => parseDates(line.text))[0]?.iso.slice(0, 4);

  for (const line of lines) {
    for (const [cellIndex, cell] of line.cells.entries()) {
      const dates = parseDates(cell);
      if (dates.length === 0) continue;
      const lower = cell.toLowerCase();
      let score = 0.7;
      if (/\b(invoice|bill|receipt|issue|document)\s*date\b|\bdate\s*of\s*(issue|invoice)\b|\bdated\b/.test(lower)) score = 0.95;
      else if (/\bdate\b|\bdt\b/.test(lower)) score = 0.9;
      if (/\b(due|delivery|order|expiry|exp|valid|supply|dispatch|po)\b/.test(lower)) score = 0.4;

      for (const date of dates) {
        if (date.iso > latestAllowed) continue;
        const adjusted = date.ambiguous ? score - 0.05 : score;
        if (!best || adjusted > best.score) best = { iso: date.iso, score: adjusted, line, cell: cellIndex };
      }
    }
  }

  // A labelled date with day and month only beats a due date: the year comes
  // from the page, and the value stays flagged
  if (pageYear && (!best || best.score < 0.6)) {
    for (const line of lines) {
      for (const [cellIndex, cell] of line.cells.entries()) {
        const lower = cell.toLowerCase();
        if (!/\bdate\b|\bdt\b/.test(lower) || /\b(due|delivery|order|expiry|exp|valid|supply|dispatch|po)\b/.test(lower)) continue;
        const match = lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.]*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?(?![\s\-\/.,']*\d)/);
        if (!match) continue;
        const [date] = parseDates(`${match[1]} ${match[2]} ${pageYear}`);
        if (date && date.iso <= latestAllowed) return field(date.iso, 0.65, line, cellIndex);
      }
    }
  }
  return best ? field(best.iso, best.score, best.line, best.cell) : NOT_FOUND;
}

// ---------------------------------------------------------------------------
// Invoice number
// ---------------------------------------------------------------------------

function findDocumentNumber(lines: Line[]): ParsedField<string> {
  const labelled =
    /\b(?:tax\s+)?(invoice|inv|bill|receipt|voucher|document|doc|order|txn|transaction)\s*(?:no|number|num|#|id|ref)?\.?\s*[:#\-]\s*([A-Z0-9][A-Z0-9\-\/_.]{0,40})|\b(invoice|inv|bill|receipt|voucher|document|doc|order)\s*(?:no|number|num|#)\.?\s+([A-Z0-9][A-Z0-9\-\/_.]{0,40})/i;
  const looksLikeId = (value: string) => /\d/.test(value) && value.length >= 2 && parseDates(value).length === 0;

  for (const line of lines) {
    for (const [cellIndex, cell] of line.cells.entries()) {
      if (/\bdate\b/i.test(cell) && !/\bno\b|#|number/i.test(cell)) continue;
      // "Invoice INV-2026-1188": the whole code, not just the part after "INV-"
      const coded = cell.match(/\b(?:tax\s+)?(?:invoice|bill|receipt)\s+([A-Z]{2,}[\-\/][A-Z0-9\-\/_.]*\d[A-Z0-9\-\/_.]*)/i);
      if (coded && looksLikeId(coded[1]!)) return field(coded[1]!.replace(/[.,;:]+$/, ""), 0.9, line, cellIndex);
      const match = cell.match(labelled);
      if (match) {
        const kind = (match[1] ?? match[3] ?? "").toLowerCase();
        const value = (match[2] ?? match[4] ?? "").replace(/[.,;:]+$/, "");
        if (looksLikeId(value)) {
          const score = /^(order|txn|transaction)$/.test(kind) ? 0.6 : 0.92;
          return field(value, score, line, cellIndex);
        }
      }
      // Label alone ("Invoice No.") with the value in the next cell or line
      if (/^(?:tax\s+)?(invoice|inv|bill|receipt)\s*(no|number|num|#)\.?\s*:?$/i.test(cell)) {
        const candidate = line.cells[cellIndex + 1] ?? lines[line.index + 1]?.cells[0] ?? "";
        const value = candidate.split(/\s+/)[0]?.replace(/[.,;:]+$/, "") ?? "";
        if (looksLikeId(value)) return field(value, 0.8, line);
      }
    }
  }
  return NOT_FOUND;
}

// ---------------------------------------------------------------------------
// GSTIN (Indian GST registration number, 15 characters with a checksum)
// ---------------------------------------------------------------------------

function findGstin(lines: Line[], customerLines: Set<number>): ParsedField<string> {
  let fallback: ParsedField<string> | null = null;
  for (const line of lines) {
    const upper = line.text.toUpperCase().replace(/[\s-]+(?=[0-9A-Z]{1,3}Z[0-9A-Z])/g, "");
    for (const match of upper.matchAll(/\b[0-9O]{2}[A-Z0-9]{5}[0-9O]{4}[A-Z0-9][0-9A-Z]Z[0-9A-Z]\b/g)) {
      // OCR often reads 0 as O in the digit positions
      const raw = match[0];
      const fixed = raw
        .split("")
        .map((char, i) => ([0, 1, 7, 8, 9, 10].includes(i) && char === "O" ? "0" : char))
        .join("");
      const valid = isValidGstin(fixed);
      const cell = line.cells.findIndex((c) => c.toUpperCase().replace(/[\s-]/g, "").includes(raw.replace(/[\s-]/g, "")));
      const cellIndex = cell === -1 ? undefined : cell;
      const result = valid ? verifiedField(fixed, 0.97, line, cellIndex) : field(fixed, 0.6, line, cellIndex);
      if (!customerLines.has(line.index)) {
        if (valid) return result;
        fallback ??= result;
      }
    }
  }
  if (fallback) return fallback;

  // Labelled but unreadable ("GSTIN: 07AAACRS5055K1Z29": OCR added characters).
  // Keep what was read with a low score, so the reviewer sees it flagged.
  for (const line of lines) {
    if (customerLines.has(line.index)) continue;
    const match = line.text.match(/\bgst\s*(?:in|no|number)\b\.?\s*[:\-]?\s*([0-9A-Z]{12,18})\b/i);
    if (match) return field(match[1]!.toUpperCase(), 0.35, line);
  }
  return NOT_FOUND;
}

// ---------------------------------------------------------------------------
// Currency
// ---------------------------------------------------------------------------

const ISO_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

function findCurrency(lines: Line[]): ParsedField<string> {
  const signals: [string, RegExp][] = [
    ["INR", /₹|\brs\b\.?|\binr\b|\brupees?\b/gi],
    ["USD", /\$\s?\d|\busd\b|\bus\s?dollars?\b/gi],
    ["EUR", /€|\beur\b|\beuros?\b/gi],
    ["GBP", /£|\bgbp\b/gi],
    ["AED", /\baed\b|\bdirhams?\b/gi],
    ["SGD", /\bsgd\b|\bs\$/gi],
    // (\b doesn't treat "č"/"ł" as letters, so end those with a lookahead)
    ["CZK", /\bkč(?=[\s.,:;)\d]|$)|\bczk\b/gi],
    ["PLN", /\bzł(?=[\s.,:;)\d]|$)|\bpln\b/gi],
    ["JPY", /¥\s?\d|\bjpy\b|円/gi],
  ];
  // Any other ISO 4217 code printed right next to an amount ("CHF 120.00", "120.00 SEK")
  for (const line of lines) {
    for (const match of line.text.matchAll(/\b([A-Z]{3})\s?\d|\d\s?([A-Z]{3})\b/g)) {
      const code = match[1] ?? match[2]!;
      if (ISO_CURRENCIES.has(code) && !signals.some(([known]) => known === code)) {
        signals.push([code, new RegExp(`\\b${code}\\b`, "g")]);
      }
    }
  }
  let best: { code: string; count: number; line: Line } | null = null;
  for (const [code, pattern] of signals) {
    let count = 0;
    let firstLine: Line | null = null;
    for (const line of lines) {
      const hits = line.text.match(pattern)?.length ?? 0;
      if (hits > 0) {
        count += hits;
        firstLine ??= line;
      }
    }
    if (firstLine && (!best || count > best.count)) best = { code, count, line: firstLine };
  }
  if (best) return { value: best.code, confidence: best.count >= 2 ? 0.95 : 0.85, evidence: best.line.text.slice(0, 200), box: best.line.box };
  // Nothing printed (common on receipts, and OCR often misses ₹): assume INR, flag it
  return { value: "INR", confidence: 0.6, evidence: "No currency printed; assumed INR", box: null };
}

// ---------------------------------------------------------------------------
// Supplier name
// ---------------------------------------------------------------------------

const COMPANY_SUFFIX =
  /\b(pvt|private|ltd|limited|llp|inc|corp|corporation|co|company|traders?|enterprises?|industries|stores?|services|solutions|supplies|suppliers|systems|technologies|tech|mart|retail|restaurant|hotel|cafe|café|bakery|pharmacy|medicals?|agency|agencies|associates|distributors|exports?|imports?|motors|logistics|hosting|studio|labs?|foods?|kitchen|stationers?|hardware|tools|gmbh|ag|kg|ug|oy|bv|nv|spa|srl|plc|pty|bhd|sdn)\b\.?|\bs\.\s?r\.\s?o\.?|\ba\.\s?s\.|\bs\.\s?a\.|\bsp\.\s?z\s?o\.\s?o\.?/i;
const NOT_A_NAME =
  /\b(tax\s*invoice|invoice|receipt|bill|cash\s*memo|estimate|quotation|original|duplicate|triplicate|copy|gstin|gst|pan|cin|fssai|date|time|phone|ph|tel|mobile|mob|email|e-mail|website|www|http|page|description|qty|amount|total|thank|welcome|bill\s*to|ship\s*to|customer|buyer|client|address|state|code|details|information|info|summary|statement|order|table|token|kot|cashier|server|guest|dine[\s-]*in|take[\s-]*away|payment|terms|bank|signature|authori[sz]ed)\b|@/i;
/** Words after "Supplier" that make it a section heading ("Supplier details"), not a name. */
const HEADING_WORD = /^(details?|information|info|name|address|particulars|company)\b\s*[:\-]?\s*/i;
/** A table header row: the business name is above it, never below. */
const TABLE_HEADER = /\b(description|qty|quantity|particulars|item|hsn|unit\s*price|rate)\b/i;
const ADDRESS_HINT = /\b\d{6}\b|\b(road|rd|street|st|lane|nagar|marg|floor|building|bldg|plot|sector|near|opp|colony|block|phase|area|city|district|india)\b/i;

function cleanName(text: string) {
  // "Bharat Electronics Ltd., 789 Industrial Estate," → the name before the address
  const parts = text.split(",");
  const addressAt = parts.findIndex((part, i) => i > 0 && (/^\s*\d/.test(part) || ADDRESS_HINT.test(part)));
  const name = addressAt > 0 ? parts.slice(0, addressAt).join(",") : text;
  return name.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.)]+$/gu, "").replace(/\s{2,}/g, " ").slice(0, 255);
}

function findSupplier(lines: Line[], customerLines: Set<number>): ParsedField<string> {
  // 1. Explicitly labelled ("Sold by: …", "Supplier name: …"), or a section
  //    heading ("SUPPLIER DETAILS") with the name in the next column or line
  for (const line of lines) {
    for (const [cellIndex, cell] of line.cells.entries()) {
      const match = cell.match(/^(sold\s*by|seller|supplier|vendor|billed\s*by|from)\b\s*[:\-]?\s*(.*)$/i);
      if (!match) continue;
      const inline = match[2]!.replace(HEADING_WORD, "").trim();
      const candidates: { text: string; line: Line; cell: number }[] = [];
      if (inline) candidates.push({ text: inline, line, cell: cellIndex });
      else {
        if (line.cells[cellIndex + 1]) candidates.push({ text: line.cells[cellIndex + 1]!, line, cell: cellIndex + 1 });
        const next = lines[line.index + 1];
        if (next) {
          const column = next.cells[cellIndex] !== undefined ? cellIndex : 0;
          candidates.push({ text: next.cells[column] ?? "", line: next, cell: column });
        }
      }
      for (const candidate of candidates) {
        const value = cleanName(candidate.text);
        const looksLikeName = /\p{L}{2,}/u.test(value) && (!NOT_A_NAME.test(value) || COMPANY_SUFFIX.test(value)) && !TABLE_HEADER.test(value);
        if (looksLikeName) return field(value, 0.88, candidate.line, candidate.cell);
      }
    }
  }

  // 2. The business name is normally one of the first lines of the page,
  //    above the item table. Titles ("TAX INVOICE", "ORDER #12") are skipped,
  //    so the first real name gets the "top of the page" bonus.
  let best: { value: string; score: number; line: Line } | null = null;
  let firstCandidate = true;
  for (const line of lines.slice(0, 10)) {
    if (line.cells.length > 1 && TABLE_HEADER.test(line.text)) break;
    if (customerLines.has(line.index)) continue;
    const cell = line.cells[0] ?? "";
    const value = cleanName(cell);
    const letters = value.replace(/[^\p{L}]/gu, "").length;
    const digits = value.replace(/\D/g, "").length;
    if (value.length < 3 || letters < 3 || digits > letters / 2) continue;
    if (NOT_A_NAME.test(value) && !COMPANY_SUFFIX.test(value)) continue;
    if (ADDRESS_HINT.test(value) && !COMPANY_SUFFIX.test(value)) continue;

    // An item row ("Consulting services   5   6,000.00") is not a name
    if (line.cells.slice(1).some((other) => parseAmounts(other).length > 0)) continue;

    let score = 0.6 - line.index * 0.02;
    if (COMPANY_SUFFIX.test(value)) score = 0.86;
    else if (firstCandidate && (value === value.toUpperCase() || /^(\p{Lu}[\p{L}'&.]*\s?)+$/u.test(value))) score = 0.8;
    firstCandidate = false;
    if (!best || score > best.score) best = { value, score, line };
  }
  return best ? field(best.value, best.score, best.line, 0) : NOT_FOUND;
}
