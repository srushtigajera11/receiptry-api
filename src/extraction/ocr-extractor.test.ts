// End-to-end extraction tests with real files: a digital PDF (text layer),
// a receipt photo (Tesseract OCR) and a scanned PDF (rendered page → OCR).
// The OCR ones take a few seconds. Run: npm test
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { makeInvoicePdf } from "../lib/sample-pdf.ts";
import { OcrExtractor } from "./ocr-extractor.ts";
import { shutdownOcr } from "./ocr/ocr-engine.ts";

const extractor = new OcrExtractor();
after(() => shutdownOcr());

// A plain receipt, drawn like a thermal-printer slip
function drawReceipt(format: "png" | "jpeg") {
  const rows = [
    ["CHAI POINT CAFE", ""],
    ["Bill No: 4521", "Date: 05/11/2026"],
    ["Masala Chai x2", "120.00"],
    ["Veg Puff x3", "330.00"],
    ["Sub Total", "450.00"],
    ["CGST 2.5%", "11.25"],
    ["SGST 2.5%", "11.25"],
    ["Total Rs.", "472.50"],
  ];
  const canvas = createCanvas(900, 120 + rows.length * 70);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#111111";
  context.font = "bold 40px Arial, Helvetica, sans-serif";
  rows.forEach(([left, right], i) => {
    const y = 90 + i * 70;
    context.textAlign = "left";
    context.fillText(left!, 50, y);
    context.textAlign = "right";
    context.fillText(right!, 850, y);
  });
  return { bytes: format === "png" ? canvas.toBuffer("image/png") : canvas.toBuffer("image/jpeg", 92), width: canvas.width, height: canvas.height };
}

// Minimal one-page PDF whose page is just a JPEG picture (no text layer),
// like the output of a phone scanner app.
function scannedPdf(jpeg: Buffer, width: number, height: number) {
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (chunk: string | Buffer) => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
    parts.push(buffer);
    length += buffer.length;
  };
  const object = (id: number, body: string | Buffer[]) => {
    offsets[id] = length;
    add(`${id} 0 obj\n`);
    if (typeof body === "string") add(body);
    else body.forEach(add);
    add("\nendobj\n");
  };
  const content = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`;

  add("%PDF-1.4\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  object(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  object(4, [
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, "latin1"),
    jpeg,
    Buffer.from("\nendstream", "latin1"),
  ]);
  object(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const xref = length;
  add(`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return Buffer.concat(parts);
}

const hasFonts = GlobalFonts.families.length > 0;

describe("OcrExtractor", () => {
  it("reads a digital PDF from its text layer", async () => {
    const pdf = makeInvoicePdf({
      supplier: "Lakeside Stationers",
      supplierAddress: "12 MG Road, Pune",
      documentNumber: "INV-2026-1188",
      issueDate: "2026-10-21",
      lines: [{ description: "A4 paper (5 reams)", quantity: 5, unitMinor: 25_000 }],
      taxLabel: "GST 18%",
      taxMinor: 22_500,
    });
    const result = await extractor.extract({ data: pdf, contentType: "application/pdf", originalFilename: "invoice.pdf" });
    assert.equal(result.extractionPayload.source, "pdf-text");
    assert.equal(result.supplierName, "Lakeside Stationers");
    assert.equal(result.totalMinor, 147_500);
    assert.equal(result.issueDate, "2026-10-21");
  });

  it("reads a receipt photo with OCR", { skip: !hasFonts && "no fonts to draw the test image", timeout: 120_000 }, async () => {
    const { bytes } = drawReceipt("png");
    const result = await extractor.extract({ data: bytes, contentType: "image/png", originalFilename: "receipt.png" });
    assert.equal(result.extractionPayload.source, "image-ocr");
    assert.equal(result.totalMinor, 47_250);
    assert.equal(result.subtotalMinor, 45_000);
    assert.equal(result.taxMinor, 2_250);
    assert.equal(result.issueDate, "2026-11-05");
    assert.equal(result.documentNumber, "4521");
  });

  it("reads a scanned PDF by rendering the page and running OCR", { skip: !hasFonts && "no fonts to draw the test image", timeout: 120_000 }, async () => {
    const { bytes, width, height } = drawReceipt("jpeg");
    const pdf = scannedPdf(bytes, width, height);
    const result = await extractor.extract({ data: pdf, contentType: "application/pdf", originalFilename: "scan.pdf" });
    assert.equal(result.extractionPayload.source, "pdf-ocr");
    assert.equal(result.totalMinor, 47_250);
  });

  it("rejects a blank image as having no text", { timeout: 120_000 }, async () => {
    const canvas = createCanvas(800, 600);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 800, 600);
    await assert.rejects(
      extractor.extract({ data: canvas.toBuffer("image/png"), contentType: "image/png", originalFilename: "blank.png" }),
      { code: "NO_TEXT_FOUND" },
    );
  });
});
