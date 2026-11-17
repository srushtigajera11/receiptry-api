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

export type TextLine = {
  text: string;
  /** 0–1. Text read from a digital PDF is exact (1); OCR lines carry the engine's confidence. */
  confidence: number;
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
/** Small photos are upscaled so characters are tall enough for OCR. */
const MIN_OCR_WIDTH = 1200;

const require = createRequire(import.meta.url);
// pdf.js wants forward slashes and a trailing slash, also on Windows
const STANDARD_FONTS_DIR =
  path.join(path.dirname(require.resolve("pdfjs-dist/package.json")), "standard_fonts").replaceAll("\\", "/") + "/";

export async function readDocumentText(data: Buffer, contentType: string): Promise<DocumentText> {
  if (contentType === "application/pdf") return readPdf(data);
  if (contentType === "image/jpeg" || contentType === "image/png") {
    const lines = await recognizeImage(await prepareImageForOcr(data));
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
      textLines.push(...pdfTextToLines(await page.getTextContent()));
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
      ocrLines.push(...(await recognizeImage(canvas.toBuffer("image/png"))));
    }
    return { source: "pdf-ocr", lines: ocrLines, pages: pageCount };
  } finally {
    await loadingTask.destroy();
  }
}

type PdfTextItem = { str: string; transform: number[]; width: number; height: number };

// pdf.js returns positioned text fragments; rebuild visual lines (top to
// bottom, left to right) so the parser sees "Total ........ 1,876.20".
function pdfTextToLines(content: { items: unknown[] }): TextLine[] {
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
    for (const item of row) {
      const x = item.transform[4]!;
      if (lastEnd !== null) {
        const gap = x - lastEnd;
        // A wide gap is a column break (label ........ amount): keep it visible
        text += gap > (item.height || 10) * 1.5 ? "   " : gap > 0.5 ? " " : "";
      }
      text += item.str;
      lastEnd = x + item.width;
    }
    return { text: text.trim(), confidence: 1 };
  });
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

// Upscales small photos (OCR needs characters ~20–30 px tall) and flattens
// transparency onto white. Large images pass through unchanged.
async function prepareImageForOcr(data: Buffer): Promise<Buffer> {
  let image;
  try {
    image = await loadImage(data);
  } catch {
    throw new ExtractionError("DOCUMENT_UNREADABLE", { retryable: false });
  }
  if (image.width >= MIN_OCR_WIDTH) return data;

  const scale = Math.min(3, MIN_OCR_WIDTH / image.width);
  const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toBuffer("image/png");
}
