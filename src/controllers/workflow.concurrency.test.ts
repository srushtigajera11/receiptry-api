// Database test: approving the same invoice from several places at once has
// exactly one winner. Every approval runs in its own transaction, re-reads the
// document and writes with a status guard (workflow.controller.ts), so the
// losers see "this document changed" and roll back: one status change, one
// "approved" audit event, one approver.
//
// Needs a real PostgreSQL: runs only when TEST_DATABASE_URL is set (CI starts
// a throwaway Postgres; locally, point it at a database you can write to).
// It creates one throwaway organization and deletes it again.
//   TEST_DATABASE_URL=postgres://… node --test src/controllers/workflow.concurrency.test.ts

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

describe("concurrent approvals", { skip: TEST_DATABASE_URL ? false : "TEST_DATABASE_URL is not set" }, () => {
  // Point the app's Prisma client at the test database before it is loaded
  process.env.DATABASE_URL = TEST_DATABASE_URL;

  let prisma: typeof import("../lib/prisma.ts").default;
  let workflow: typeof import("./workflow.controller.ts");
  const organizationId = randomUUID();
  const userIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  before(async () => {
    prisma = (await import("../lib/prisma.ts")).default;
    workflow = await import("./workflow.controller.ts");
    await prisma.organization.create({
      // An expiry, so an interrupted run is also removed by the demo clean-up
      data: { id: organizationId, name: "Concurrency test", demoExpiresAt: new Date() },
    });
    for (const [i, id] of userIds.entries()) {
      await prisma.user.create({ data: { id, email: `concurrency-${organizationId}-${i}@test.invalid`, passwordHash: "x" } });
      await prisma.organizationMember.create({ data: { organizationId, userId: id, role: "owner" } });
    }
  });

  after(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  async function invoiceAwaitingReview() {
    const documentId = randomUUID();
    await prisma.document.create({
      data: {
        id: documentId,
        organizationId,
        uploadedByUserId: userIds[0]!,
        storageKey: `${organizationId}/${documentId}.pdf`,
        originalFilename: "invoice.pdf",
        contentType: "application/pdf",
        sizeBytes: 1,
        sha256: documentId.replace(/-/g, "").padEnd(64, "0"),
        status: "needs_review",
      },
    });
    await prisma.expenseRecord.create({
      data: {
        organizationId,
        documentId,
        supplierName: "Office World Supplies",
        issueDate: new Date("2026-12-01"),
        currencyCode: "INR",
        subtotalMinor: 245000,
        taxMinor: 44100,
        totalMinor: 289100,
        reviewStatus: "needs_review",
      },
    });
    return documentId;
  }

  function approve(documentId: string, actorUserId: string) {
    return prisma.$transaction((tx) =>
      workflow.approveInTransaction(tx, {
        documentId,
        organizationId,
        actorUserId,
        exceptionNote: null,
        from: "needs_review",
      }),
    );
  }

  it("two reviewers clicking Approve at the same moment: one wins, the other gets 409", async () => {
    // Two requests don't always overlap in time, so race on several invoices
    for (let round = 0; round < 5; round++) {
      const documentId = await invoiceAwaitingReview();
      const results = await Promise.allSettled([approve(documentId, userIds[0]!), approve(documentId, userIds[1]!)]);

      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, `round ${round}`);
      const [lost] = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      assert.ok(lost!.reason instanceof workflow.WorkflowError, String(lost!.reason));
      assert.equal(lost!.reason.status, 409);

      const document = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, include: { expense: true } });
      assert.equal(document.status, "approved");
      assert.equal(document.expense!.reviewStatus, "approved");
      assert.equal(await prisma.auditEvent.count({ where: { documentId, eventType: "approved" } }), 1);
    }
  });

  it("five at once still approve exactly once, by whoever won", async () => {
    const documentId = await invoiceAwaitingReview();
    const results = await Promise.allSettled(userIds.map((userId) => approve(documentId, userId)));

    const winners = results.flatMap((r, i) => (r.status === "fulfilled" ? [userIds[i]] : []));
    assert.equal(winners.length, 1);
    for (const r of results) {
      if (r.status === "rejected") assert.equal((r.reason as InstanceType<typeof workflow.WorkflowError>).status, 409);
    }

    const expense = await prisma.expenseRecord.findUniqueOrThrow({ where: { documentId } });
    assert.equal(expense.approvedByUserId, winners[0]);
    const audits = await prisma.auditEvent.findMany({ where: { documentId, eventType: "approved" } });
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.actorUserId, winners[0]);
  });
});
