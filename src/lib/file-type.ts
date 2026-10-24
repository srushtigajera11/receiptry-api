// Detects the real file type from its first bytes ("magic numbers") instead of
// trusting the client's filename or Content-Type header (spec FR-1, §13).

export type AllowedFileType = {
  contentType: "application/pdf" | "image/png" | "image/jpeg";
  extension: ".pdf" | ".png" | ".jpg";
};

const SIGNATURES: { bytes: number[]; type: AllowedFileType }[] = [
  { bytes: [0x25, 0x50, 0x44, 0x46, 0x2d], type: { contentType: "application/pdf", extension: ".pdf" } }, // %PDF-
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], type: { contentType: "image/png", extension: ".png" } },
  { bytes: [0xff, 0xd8, 0xff], type: { contentType: "image/jpeg", extension: ".jpg" } },
];

export function detectFileType(data: Buffer): AllowedFileType | null {
  for (const { bytes, type } of SIGNATURES) {
    if (data.length >= bytes.length && bytes.every((b, i) => data[i] === b)) {
      return type;
    }
  }
  return null;
}

// Display-only filename: drop any path, control characters and characters that
// cause trouble in headers or on disk, and cap the length (DB column is 255).
export function sanitizeFilename(name: string, fallbackExtension: string) {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleaned || `document${fallbackExtension}`;
}
