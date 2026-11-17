// Try the extractor on any file and see what it read, and from which line.
//   npm run extract:check -- path/to/receipt.jpg
// Runs locally only: no database, no storage, nothing is uploaded.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { OcrExtractor } from "../src/extraction/ocr-extractor.ts";
import { shutdownOcr } from "../src/extraction/ocr/ocr-engine.ts";

const file = process.argv[2];
if (!file) {
  console.error("Usage: npm run extract:check -- <file.pdf|.jpg|.png>");
  process.exit(1);
}

const types: Record<string, string> = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
const contentType = types[path.extname(file).toLowerCase()];
if (!contentType) {
  console.error("Supported files: PDF, JPG, PNG");
  process.exit(1);
}

try {
  const result = await new OcrExtractor().extract({ data: await readFile(file), contentType, originalFilename: path.basename(file) });
  const payload = result.extractionPayload as { evidence: Record<string, string | null> } & Record<string, unknown>;
  console.log(`\nRead with ${payload.engine} (${payload.source}), ${payload.lineCount} lines, ${payload.durationMs} ms`);
  console.log(`Average line confidence: ${Math.round(Number(payload.averageLineConfidence) * 100)}%\n`);
  for (const key of Object.keys(result.confidenceByField)) {
    const value = result[key as keyof typeof result];
    const confidence = Math.round(result.confidenceByField[key]! * 100);
    const flag = confidence === 0 ? "  (not found)" : confidence < 80 ? "  ⚠ check" : "";
    console.log(`${key.padEnd(15)} ${String(value ?? "—").padEnd(28)} ${String(confidence).padStart(3)}%${flag}`);
    if (payload.evidence[key]) console.log(`${"".padEnd(15)} ↳ "${payload.evidence[key]}"`);
  }
} catch (error) {
  console.error("Extraction failed:", (error as { code?: string }).code ?? error);
  process.exitCode = 1;
} finally {
  await shutdownOcr();
}
