// Indian GST registration number (GSTIN): 15 characters
//   2-digit state code · 10-character PAN · entity number · "Z" · check character
// The last character is a mod-36 checksum over the first 14, so most typos and
// OCR misreads are caught.

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_SHAPE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function isValidGstin(gstin: string): boolean {
  if (!GSTIN_SHAPE.test(gstin)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GSTIN_CHARS.indexOf(gstin[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === gstin[14];
}

/** Looks like an Indian GSTIN attempt (starts with a 2-digit state code) rather than another country's tax ID. */
export function looksLikeGstin(value: string): boolean {
  return /^\d{2}[A-Z0-9]{10,16}$/.test(value);
}
