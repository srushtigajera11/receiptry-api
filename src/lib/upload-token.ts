import { createHmac, timingSafeEqual } from "node:crypto";

// A short-lived, signed "upload ticket" for direct-to-storage uploads.
// POST /api/documents/uploads hands it out together with the signed PUT URL;
// POST /api/documents/uploads/complete only accepts a ticket this server
// signed, for the same organization and user, before it expires. That way the
// "complete" step can't be pointed at someone else's storage key.

export type UploadTicket = {
  documentId: string;
  storageKey: string;
  organizationId: string;
  userId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  expiresAt: number; // ms since epoch
};

function secret() {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("SESSION_SECRET is required to sign upload tickets");
  return value;
}

function sign(payload: string) {
  return createHmac("sha256", secret()).update(`upload-ticket:${payload}`).digest("base64url");
}

export function createUploadTicket(ticket: UploadTicket): string {
  const payload = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

// Returns the ticket, or null if it's malformed, tampered with or expired.
export function verifyUploadTicket(token: unknown): UploadTicket | null {
  if (typeof token !== "string" || token.length > 4096) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const ticket = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as UploadTicket;
    if (typeof ticket.expiresAt !== "number" || ticket.expiresAt < Date.now()) return null;
    return ticket;
  } catch {
    return null;
  }
}
