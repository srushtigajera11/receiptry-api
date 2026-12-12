// One-click demo workspaces (database + storage side; the contents are in
// lib/demo-workspace.ts).
//
// "Try the demo" creates a private organization with sample invoices and a
// throwaway user, then logs the visitor in. Nobody shares a demo account, so
// one visitor can't break the demo for the next. Each workspace is deleted,
// with its files and history, DEMO_LIFETIME_HOURS after it was created: the
// one place the app deletes audit history (decision log: demo workspaces).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import { AuditEventType, DocumentStatus, MemberRole, ReviewStatus, type Prisma } from "@prisma/client";
import prisma from "../lib/prisma.ts";
import { storage } from "../storage/index.ts";
import { makeInvoicePdf } from "../lib/sample-pdf.ts";
import { extractor } from "../extraction/index.ts";
import {
  buildDemoDocuments,
  demoEmail,
  demoExpiresAt,
  DEMO_EMAIL_DOMAIN,
  DEMO_ORGANIZATION_NAME,
  type DemoDocument,
} from "../lib/demo-workspace.ts";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const REVIEW_STATUS: Partial<Record<DemoDocument["status"], ReviewStatus>> = {
  needs_review: ReviewStatus.needs_review,
  approved: ReviewStatus.approved,
  archived: ReviewStatus.archived,
};

export type DemoWorkspace = {
  user: { id: string; email: string };
  organization: { id: string; name: string; demoExpiresAt: Date };
};

export async function createDemoWorkspace(now = new Date()): Promise<DemoWorkspace> {
  const organizationId = randomUUID();
  const userId = randomUUID();
  const email = demoEmail(randomBytes(6).toString("hex"));
  // Nobody can log in with this password: it is random and never shown.
  // The visitor gets in through the session that /api/auth/demo starts.
  const passwordHash = await bcrypt.hash(randomBytes(32).toString("base64url"), 10);
  const expiresAt = demoExpiresAt(now);

  const files = buildDemoDocuments(now).map((doc) => {
    const id = randomUUID();
    const pdf = makeInvoicePdf(doc.invoice);
    return {
      doc,
      id,
      pdf,
      // Storage keys follow the app's rule: <orgId>/<documentId>.<ext>
      storageKey: `${organizationId}/${id}.pdf`,
      sha256: createHash("sha256").update(pdf).digest("hex"),
    };
  });

  // Run the real extractor over every invoice that starts out read, so the
  // review screen's click-to-source highlights and confidence scores work in
  // the demo too. The stored values stay the demo's own (the lunch receipt's
  // misread total included); a failed read just leaves the highlights out.
  const reads = new Map<string, { extractionPayload: Prisma.InputJsonValue; confidenceByField: Prisma.InputJsonValue }>();
  for (const f of files) {
    if (!f.doc.expense) continue;
    try {
      const read = await extractor.extract({ data: f.pdf, contentType: "application/pdf", originalFilename: f.doc.filename });
      const confidence = { ...read.confidenceByField };
      if (f.doc.misread) for (const field of f.doc.misread) confidence[field] = 0.55;
      reads.set(f.id, { extractionPayload: read.extractionPayload as Prisma.InputJsonValue, confidenceByField: confidence });
    } catch (error) {
      console.warn(`Demo extraction skipped for ${f.doc.filename}: ${(error as Error).message}`);
    }
  }

  // Files first: if the database write fails, the files are removed again.
  await Promise.all(files.map((f) => storage.save(f.storageKey, f.pdf)));

  try {
    await prisma.$transaction(async (tx) => {
      await tx.organization.create({
        data: { id: organizationId, name: DEMO_ORGANIZATION_NAME, demoExpiresAt: expiresAt },
      });
      await tx.user.create({ data: { id: userId, email, passwordHash } });
      await tx.organizationMember.create({ data: { organizationId, userId, role: MemberRole.owner } });

      const audits: Prisma.AuditEventCreateManyInput[] = [];
      for (const { doc, id, pdf, storageKey, sha256 } of files) {
        const uploadedAt = doc.uploadedAt;
        const readAt = new Date(uploadedAt.getTime() + MINUTE_MS);

        await tx.document.create({
          data: {
            id,
            organizationId,
            uploadedByUserId: userId,
            storageKey,
            originalFilename: doc.filename,
            contentType: "application/pdf",
            sizeBytes: pdf.length,
            sha256,
            status: DocumentStatus[doc.status],
            failureCode: doc.status === "failed" ? "EXTRACTION_TIMEOUT" : null,
            attemptCount: doc.status === "uploaded" ? 0 : 1,
            createdAt: uploadedAt,
          },
        });
        audits.push({ organizationId, documentId: id, actorUserId: userId, eventType: AuditEventType.uploaded, createdAt: uploadedAt });

        if (doc.status === "failed") {
          audits.push({
            organizationId,
            documentId: id,
            eventType: AuditEventType.extraction_failed,
            after: { failureCode: "EXTRACTION_TIMEOUT" },
            createdAt: readAt,
          });
        }

        const reviewStatus = REVIEW_STATUS[doc.status];
        if (doc.expense && reviewStatus) {
          const approvedAt = new Date(uploadedAt.getTime() + DAY_MS);
          await tx.expenseRecord.create({
            data: {
              organizationId,
              documentId: id,
              ...doc.expense,
              ...reads.get(id),
              reviewStatus,
              ...(reviewStatus === ReviewStatus.approved ? { approvedByUserId: userId, approvedAt } : {}),
            },
          });
          audits.push({ organizationId, documentId: id, eventType: AuditEventType.extraction_completed, createdAt: readAt });
          if (reviewStatus === ReviewStatus.approved) {
            audits.push({ organizationId, documentId: id, actorUserId: userId, eventType: AuditEventType.approved, createdAt: approvedAt });
          } else if (reviewStatus === ReviewStatus.archived) {
            audits.push({ organizationId, documentId: id, actorUserId: userId, eventType: AuditEventType.archived, createdAt: approvedAt });
          }
        }
      }
      await tx.auditEvent.createMany({ data: audits });
    });
  } catch (error) {
    await Promise.allSettled(files.map((f) => storage.delete(f.storageKey)));
    throw error;
  }

  return {
    user: { id: userId, email },
    organization: { id: organizationId, name: DEMO_ORGANIZATION_NAME, demoExpiresAt: expiresAt },
  };
}

/**
 * Deletes demo workspaces whose time is up: their files, then the
 * organization (documents, expenses, disputes and audit history go with it)
 * and its throwaway users. Safe to run from several places at once: each
 * delete is guarded by the expiry, so a workspace is removed exactly once.
 * Returns how many were deleted.
 */
export async function deleteExpiredDemoWorkspaces(now = new Date(), batchSize = 20): Promise<number> {
  const expired = await prisma.organization.findMany({
    where: { demoExpiresAt: { lte: now } },
    select: {
      id: true,
      documents: { select: { storageKey: true } },
      members: { select: { userId: true } },
    },
    take: batchSize,
  });

  let deleted = 0;
  for (const org of expired) {
    const removed = await prisma.$transaction(async (tx) => {
      // Disputes first: a dispute's correction document is a RESTRICT link,
      // which would stop the cascade from the organization.
      await tx.dispute.deleteMany({ where: { organizationId: org.id } });
      const { count } = await tx.organization.deleteMany({
        where: { id: org.id, demoExpiresAt: { lte: now } },
      });
      if (count === 0) return false; // another request got here first
      await tx.user.deleteMany({
        where: {
          id: { in: org.members.map((m) => m.userId) },
          email: { endsWith: `@${DEMO_EMAIL_DOMAIN}` },
          memberships: { none: {} },
        },
      });
      return true;
    });
    if (!removed) continue;
    deleted += 1;
    await Promise.allSettled(org.documents.map((d) => storage.delete(d.storageKey)));
  }
  return deleted;
}
