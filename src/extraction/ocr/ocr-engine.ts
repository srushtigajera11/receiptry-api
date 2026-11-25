// Tesseract OCR (tesseract.js: WebAssembly, runs inside Node, no system
// install). The English model ships in node_modules (@tesseract.js-data/eng),
// so nothing is downloaded at runtime.
//
// One OCR worker is shared and created on first use. It holds ~175 MB (measured), so
// it is shut down after a few idle minutes: the API also runs on small
// instances (Render free tier, 512 MB).

import { createRequire } from "node:module";
import { createWorker, OEM, PSM, type Worker } from "tesseract.js";
import { ExtractionError } from "../extraction.ts";
import type { TextLine } from "./read-document.ts";
import { unionBox, type SourceBox } from "./geometry.ts";

const require = createRequire(import.meta.url);
const englishModel = require("@tesseract.js-data/eng") as { langPath: string; gzip: boolean };

const IDLE_SHUTDOWN_MS = 3 * 60 * 1000;
const PAGE_TIMEOUT_MS = 90 * 1000;

let workerPromise: Promise<Worker> | null = null;
let idleTimer: NodeJS.Timeout | null = null;

function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await createWorker("eng", OEM.LSTM_ONLY, {
        langPath: englishModel.langPath,
        gzip: englishModel.gzip,
        cacheMethod: "none", // the model is local; don't write a cache file
      });
      await worker.setParameters({
        // Receipts are mostly one column of label/amount lines
        tessedit_pageseg_mode: PSM.SINGLE_COLUMN,
        preserve_interword_spaces: "1",
        // Photos rarely carry real DPI metadata; a fixed value also stops
        // Tesseract printing "Estimating resolution" for every image
        user_defined_dpi: "300",
      });
      return worker;
    })().catch((error) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void shutdownOcr(), IDLE_SHUTDOWN_MS);
  idleTimer.unref(); // never keep the process alive just for this
}

export async function shutdownOcr() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const pending = workerPromise;
  workerPromise = null;
  if (pending) await (await pending).terminate().catch(() => undefined);
}

/**
 * OCRs one image (PNG/JPEG bytes) into lines with 0–1 confidence and the
 * line's position as a fraction of the page (for highlighting on the preview).
 */
export async function recognizeImage(image: Buffer, size: { width: number; height: number; page: number }): Promise<TextLine[]> {
  const worker = await getWorker();
  let timeout: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      worker.recognize(image, {}, { blocks: true }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new ExtractionError("OCR_TIMEOUT")), PAGE_TIMEOUT_MS);
      }),
    ]);

    const lines: TextLine[] = [];
    for (const block of result.data.blocks ?? []) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph.lines) {
          const text = line.text.replace(/\s+$/u, "");
          if (!text.trim()) continue;
          const toBox = ({ x0, y0, x1, y1 }: { x0: number; y0: number; x1: number; y1: number }): SourceBox => ({
            page: size.page,
            x: x0 / size.width,
            y: y0 / size.height,
            w: (x1 - x0) / size.width,
            h: (y1 - y0) / size.height,
          });
          // Columns: the text splits at 3+ spaces; hand each column its words in order
          const words = line.words.filter((word) => word.text.trim());
          const columns = text.trim().split(/\s{3,}/);
          const counts = columns.map((column) => column.split(/\s+/).filter(Boolean).length);
          let cellBoxes: SourceBox[] | undefined;
          if (counts.reduce((a, b) => a + b, 0) === words.length) {
            let next = 0;
            cellBoxes = counts.map((count) => unionBox(words.slice(next, (next += count)).map((word) => toBox(word.bbox)))!);
          }
          lines.push({
            text,
            confidence: Math.max(0, Math.min(1, line.confidence / 100)),
            box: toBox(line.bbox),
            ...(cellBoxes ? { cellBoxes } : {}),
          });
        }
      }
    }
    return lines;
  } catch (error) {
    if (error instanceof ExtractionError) {
      await shutdownOcr(); // a stuck worker is replaced on the next attempt
      throw error;
    }
    throw new ExtractionError("OCR_FAILED", { message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (timeout) clearTimeout(timeout);
    scheduleIdleShutdown();
  }
}
