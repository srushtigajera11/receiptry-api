// Page geometry shared by the reader, the OCR engine and the parser. Kept free
// of pdf.js / canvas imports so the parser stays a pure, fast-to-test module.

/** Where something sits on its page, as fractions of the page width/height (top-left origin). */
export type SourceBox = { page: number; x: number; y: number; w: number; h: number };

/** Bounding rectangle of several boxes on the same page. */
export function unionBox(boxes: SourceBox[]): SourceBox | undefined {
  if (boxes.length === 0) return undefined;
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.w));
  const bottom = Math.max(...boxes.map((b) => b.y + b.h));
  return { page: boxes[0]!.page, x: left, y: top, w: right - left, h: bottom - top };
}
