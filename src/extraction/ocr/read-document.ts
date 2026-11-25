// Turns an uploaded file into lines of text, the cheapest way that works:
//
//   1. Digital PDF (made by billing software) → read the text that is already
//      inside it with pdf.js. Exact, instant, confidence 1.
//   2. Scanned PDF (pages are pictures, no text inside) → render each page to
//      an image and run OCR.
//   3. Photo / scan (JPG, PNG) → OCR.
//
// Everything here is open source and runs on the API server: no external
// service, no per-document cost.

import path from "node:path";
import { createRequire } from "node:module";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { ExtractionError } from "../extraction.ts";
import { recognizeImage } from "./ocr-engine.ts";
import { unionBox, type SourceBox } from "./geometry.ts";

export type { SourceBox };

export type TextLine = {
  text: string;
  /** 0–1. Text read from a digital PDF is exact (1); OCR lines carry the engine's confidence. */
  confidence: number;
  /** Position on the page, for highlighting where a value was read. */
  box?: SourceBox;
  /** One box per column of the line (the text split at 3+ spaces), when known. */
  cellBoxes?: SourceBox[];
};

export type DocumentText = {
  source: "pdf-text" | "pdf-ocr" | "image-ocr";
  lines: TextLine[];
  pages: number;
};

/** Only the first pages carry header and totals; long attachments aren't worth OCR time. */
const MAX_PAGES = 3;
/** Fewer characters than this per page means "no real text layer": treat as a scan. */
const MIN_TEXT_CHARS_PER_PAGE = 25;
/** Render scale for scanned PDFs: ~150–200 DPI, the sweet spot for Tesseract. */
const PDF_RENDER_SCALE = 2;
/** Small photos are upscaled so characters are tall enough for OCR… */
const MIN_OCR_WIDTH = 1200;
/** …and very large ones (12 MP phone photos) scaled down: faster, no accuracy loss. */
const MAX_OCR_SIDE = 2600;

const require = createRequire(import.meta.url);
// pdf.js wants forward slashes and a trailing slash, also on Windows
const STANDARD_FONTS_DIR =
  path.join(path.dirname(require.resolve("pdfjs-dist/package.json")), "standard_fonts").replaceAll("\\", "/") + "/";

export async function readDocumentText(data: Buffer, contentType: string): Promise<DocumentText> {
  if (contentType === "application/pdf") return readPdf(data);
  if (contentType === "image/jpeg" || contentType === "image/png") {
    const image = await prepareImageForOcr(data);
    const lines = await recognizeImage(image.png, { width: image.width, height: image.height, page: 1 });
    return { source: "image-ocr", lines, pages: 1 };
  }
  throw new ExtractionError("UNSUPPORTED_FILE_TYPE", { retryable: false });
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

async function readPdf(data: Buffer): Promise<DocumentText> {
  const loadingTask = getDocument({
    data: new Uint8Array(data),
    standardFontDataUrl: STANDARD_FONTS_DIR,
    verbosity: 0,
  });
  let pdf;
  try {
    pdf = await loadingTask.promise;
  } catch {
    await loadingTask.destroy();
    // Corrupt, encrypted or not really a PDF: retrying won't help
    throw new ExtractionError("DOCUMENT_UNREADABLE", { retryable: false });
  }

  try {
    const pageCount = Math.min(pdf.numPages, MAX_PAGES);
    const textLines: TextLine[] = [];
    for (let n = 1; n <= pageCount; n++) {
      const page = await pdf.getPage(n);
      textLines.push(...pdfTextToLines(await page.getTextContent(), page.getViewport({ scale: 1 }), n));
    }

    const characters = textLines.reduce((sum, line) => sum + line.text.replace(/\s/g, "").length, 0);
    if (characters >= MIN_TEXT_CHARS_PER_PAGE * pageCount) {
      return { source: "pdf-text", lines: textLines, pages: pageCount };
    }

    // Scanned PDF: render each page and OCR it
    const ocrLines: TextLine[] = [];
    for (let n = 1; n <= pageCount; n++) {
      const page = await pdf.getPage(n);
      const viewport = page.getViewport({ scale: PDF_RENDER_SCALE });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport,
      }).promise;
      ocrLines.push(...(await recognizeImage(canvas.toBuffer("image/png"), { width: canvas.width, height: canvas.height, page: n })));
    }
    return { source: "pdf-ocr", lines: ocrLines, pages: pageCount };
  } finally {
    await loadingTask.destroy();
  }
}

type PdfTextItem = { str: string; transform: number[]; width: number; height: number };

type Viewport = {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
};

// pdf.js returns positioned text fragments; rebuild visual lines (top to
// bottom, left to right) so the parser sees "Total ........ 1,876.20", and
// remember each line's rectangle on the page.
function pdfTextToLines(content: { items: unknown[] }, viewport: Viewport, pageNumber: number): TextLine[] {
  const items = content.items.filter(
    (item): item is PdfTextItem => typeof (item as PdfTextItem).str === "string" && (item as PdfTextItem).str.trim() !== "",
  );

  // PDF y grows upwards: sort top to bottom, then left to right
  items.sort((a, b) => b.transform[5]! - a.transform[5]! || a.transform[4]! - b.transform[4]!);

  const rows: PdfTextItem[][] = [];
  for (const item of items) {
    const row = rows.at(-1);
    const tolerance = Math.max(2, (item.height || 10) * 0.5);
    if (row && Math.abs(row[0]!.transform[5]! - item.transform[5]!) <= tolerance) row.push(item);
    else rows.push([item]);
  }

  return rows.map((row) => {
    row.sort((a, b) => a.transform[4]! - b.transform[4]!);
    let text = "";
    let lastEnd: number | null = null;
    // PDF-space rectangles: one per column (cell) of the row
    const cells: { left: number; right: number; bottom: number; top: number }[] = [];
    for (const item of row) {
      const x = item.transform[4]!;
      const baseline = item.transform[5]!;
      // Font size from the text matrix when pdf.js reports no height
      const size = item.height || Math.hypot(item.transform[2]!, item.transform[3]!) || 10;
      let newCell = cells.length === 0;
      if (lastEnd !== null) {
        const gap = x - lastEnd;
        // A wide gap is a column break (label ........ amount): keep it visible
        const columnBreak = gap > (item.height || 10) * 1.5;
        text += columnBreak ? "   " : gap > 0.5 ? " " : "";
        newCell ||= columnBreak;
      }
      if (newCell) cells.push({ left: x, right: x + item.width, bottom: Infinity, top: -Infinity });
      const cell = cells.at(-1)!;
      cell.left = Math.min(cell.left, x);
      cell.right = Math.max(cell.right, x + item.width);
      cell.bottom = Math.min(cell.bottom, baseline - size * 0.25); // descenders
      cell.top = Math.max(cell.top, baseline + size * 0.85); // ascenders
      text += item.str;
      lastEnd = x + item.width;
    }
    // PDF space (y up) → viewport (y down, page rotation applied) → page fractions
    const toBox = (c: (typeof cells)[number]): SourceBox => {
      const [ax, ay] = viewport.convertToViewportPoint(c.left, c.bottom) as [number, number];
      const [bx, by] = viewport.convertToViewportPoint(c.right, c.top) as [number, number];
      return {
        page: pageNumber,
        x: Math.min(ax, bx) / viewport.width,
        y: Math.min(ay, by) / viewport.height,
        w: Math.abs(bx - ax) / viewport.width,
        h: Math.abs(by - ay) / viewport.height,
      };
    };
    const cellBoxes = cells.map(toBox);
    const trimmed = text.trim();
    // Keep per-column boxes only when they line up with the text's columns
    const aligned = trimmed.split(/\s{3,}/).length === cellBoxes.length;
    const box = unionBox(cellBoxes);
    return { text: trimmed, confidence: 1, ...(box ? { box } : {}), ...(aligned ? { cellBoxes } : {}) };
  });
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

// Every photo is redrawn before OCR:
//  - upright: loadImage applies the EXIF orientation of phone photos, exactly
//    as browsers do, so OCR reads the text the right way up and the line
//    positions match the preview the reviewer sees
//  - sized for OCR: small images upscaled (characters ~20–30 px tall), huge
//    ones scaled down
//  - transparency flattened onto white
async function prepareImageForOcr(data: Buffer): Promise<{ png: Buffer; width: number; height: number }> {
  let image;
  try {
    image = await loadImage(data);
  } catch {
    throw new ExtractionError("DOCUMENT_UNREADABLE", { retryable: false });
  }
  if (!image.width || !image.height) throw new ExtractionError("DOCUMENT_UNREADABLE", { retryable: false });

  const longest = Math.max(image.width, image.height);
  const scale =
    image.width < MIN_OCR_WIDTH ? Math.min(3, MIN_OCR_WIDTH / image.width) : longest > MAX_OCR_SIDE ? MAX_OCR_SIDE / longest : 1;
  const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { png: canvas.toBuffer("image/png"), width: canvas.width, height: canvas.height };
}

// ---------------------------------------------------------------------------
// Page images for the review screen
// ---------------------------------------------------------------------------

/**
 * Renders one PDF page to a PNG about `targetWidth` px wide, so the review
 * screen can draw source highlights on top of it (a browser PDF viewer can't
 * be drawn over). Returns null when the page doesn't exist.
 */
export async function renderPdfPage(data: Buffer, pageNumber: number, targetWidth = 1100): Promise<Buffer | null> {
  const loadingTask = getDocument({ data: new Uint8Array(data), standardFontDataUrl: STANDARD_FONTS_DIR, verbosity: 0 });
  try {
    const pdf = await loadingTask.promise;
    if (pageNumber < 1 || pageNumber > pdf.numPages) return null;
    const page = await pdf.getPage(pageNumber);
    const scale = Math.min(3, Math.max(0.5, targetWidth / page.getViewport({ scale: 1 }).width));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
    }).promise;
    return canvas.toBuffer("image/png");
  } finally {
    await loadingTask.destroy();
  }
}
