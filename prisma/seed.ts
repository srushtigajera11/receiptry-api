// =============================================================================
// Seed Script — populates the database with demo data
// =============================================================================
// Run with: npx prisma db seed
// This creates:
//   - 1 demo organization ("Receiptry Demo Co.")
//   - 1 demo user (demo@receiptry.com / demo1234)
//   - Links them with the "owner" role
//   - 5 sample documents in various statuses with expense records
//   - Audit events for each document
// =============================================================================

import "../src/lib/load-env.ts";
import { DocumentStatus, ReviewStatus, MemberRole, AuditEventType } from "@prisma/client";
import * as bcrypt from "bcrypt";
// Reuse the app's client: Prisma 7 requires the PrismaPg driver adapter
import prisma from "../src/lib/prisma.ts";
import { createHash } from "node:crypto";
import { storage } from "../src/storage/index.ts";
import { makeInvoicePdf, type SampleInvoice } from "../src/lib/sample-pdf.ts";

async function main() {
  console.log("🌱 Seeding database...\n");

  // --------------------------------------------------------------------------
  // 1. Create the demo organization
  // --------------------------------------------------------------------------
  const org = await prisma.organization.upsert({
    where: { id: "a1b2c3d4-0001-4000-8000-000000000001" },
    update: {},
    create: {
      id: "a1b2c3d4-0001-4000-8000-000000000001",
      name: "Receiptry Demo Co.",
    },
  });
  console.log(`✅ Organization: ${org.name}`);

  // --------------------------------------------------------------------------
  // 2. Create the demo user
  // --------------------------------------------------------------------------
  const passwordHash = await bcrypt.hash("demo1234", 12);
  const user = await prisma.user.upsert({
    where: { email: "demo@receiptry.com" },
    update: {},
    create: {
      id: "b2c3d4e5-0002-4000-8000-000000000002",
      email: "demo@receiptry.com",
      passwordHash,
    },
  });
  console.log(`✅ User: ${user.email} (password: demo1234)`);

  // --------------------------------------------------------------------------
  // 3. Link user → organization as owner
  // --------------------------------------------------------------------------
  await prisma.organizationMember.upsert({
    where: {
      organizationId_userId: {
        organizationId: org.id,
        userId: user.id,
      },
    },
    update: {},
    create: {
      organizationId: org.id,
      userId: user.id,
      role: MemberRole.owner,
    },
  });
  console.log(`✅ Membership: ${user.email} → ${org.name} (owner)\n`);

  // --------------------------------------------------------------------------
  // 4. Create sample documents with expense records
  // --------------------------------------------------------------------------
  // Synthetic invoice PDFs for the demo documents — line items add up to the
  // seeded expense values (the café receipt's PDF shows the correct total; the
  // seeded extraction misread it, which is what the mismatch check demos).
  const INVOICES: Record<string, SampleInvoice> = {
    "d0000001-0001-4000-8000-000000000001": {
      supplier: "Office World Supplies", supplierAddress: "14 MG Road, Bengaluru 560001 - GSTIN 29ABCDE1234F1Z5",
      documentNumber: "INV-2026-0451", issueDate: "2026-10-15", taxLabel: "GST 18%", taxMinor: 44100,
      lines: [
        { description: "A4 copier paper (box of 5 reams)", quantity: 10, unitMinor: 12500 },
        { description: "Laser toner cartridge", quantity: 2, unitMinor: 45000 },
        { description: "Heavy-duty stapler", quantity: 3, unitMinor: 10000 },
      ],
    },
    "d0000001-0002-4000-8000-000000000002": {
      supplier: "FastNet Broadband", supplierAddress: "Plot 7, Cyber City, Gurugram 122002 - GSTIN 06FNBPL5521K1Z2",
      documentNumber: "FB-1029384", issueDate: "2026-10-01", taxLabel: "GST 18%", taxMinor: 15246,
      lines: [{ description: "Fibre 200 Mbps plan - October 2026", quantity: 1, unitMinor: 84700 }],
    },
    "d0000001-0003-4000-8000-000000000003": {
      supplier: "Cafe Mocha Bistro", supplierAddress: "22 Linking Road, Bandra West, Mumbai 400050",
      documentNumber: null, issueDate: "2026-10-18", taxLabel: "GST 5%", taxMinor: 6750,
      lines: [
        { description: "Business lunch set", quantity: 4, unitMinor: 28000 },
        { description: "Fresh lime soda", quantity: 4, unitMinor: 5750 },
      ],
    },
    "d0000001-0004-4000-8000-000000000004": {
      supplier: "PrintPro Cartridges", supplierAddress: "B-12 Okhla Phase II, New Delhi 110020",
      documentNumber: "PP-55120", issueDate: "2026-10-19", taxLabel: "GST 18%", taxMinor: 13680,
      lines: [{ description: "Toner cartridge 26A (black)", quantity: 2, unitMinor: 38000 }],
    },
    "d0000001-0005-4000-8000-000000000005": {
      supplier: "QuickShip Logistics", supplierAddress: "Unit 4, Andheri East, Mumbai 400069",
      documentNumber: "QS-2026-7890", issueDate: "2026-09-28", taxLabel: "GST 18%", taxMinor: 8100,
      lines: [{ description: "Express parcel delivery (intercity)", quantity: 3, unitMinor: 15000 }],
    },
    "d0000001-0006-4000-8000-000000000006": {
      supplier: "Paper Mart", supplierAddress: "45 Commercial Street, Bengaluru 560001",
      documentNumber: "SM-3381", issueDate: "2026-10-21", taxLabel: "GST 18%", taxMinor: 25200,
      lines: [
        { description: "A5 ruled notebooks", quantity: 20, unitMinor: 4500 },
        { description: "Gel pens (blue)", quantity: 50, unitMinor: 1000 },
      ],
    },
    "d0000001-0007-4000-8000-000000000007": {
      supplier: "CloudNest Hosting", supplierAddress: "Level 9, Hitec City, Hyderabad 500081",
      documentNumber: "CNH-10293", issueDate: "2026-10-01", taxLabel: "GST 18%", taxMinor: 50400,
      lines: [
        { description: "VPS 4 vCPU / 8 GB - October 2026", quantity: 1, unitMinor: 250000 },
        { description: "Daily backups add-on", quantity: 1, unitMinor: 30000 },
      ],
    },
    "d0000001-0008-4000-8000-000000000008": {
      supplier: "Lakeview Residency", supplierAddress: "Lake Road, Lonavala 410401",
      documentNumber: "LR-88213", issueDate: "2026-09-10", taxLabel: "GST 12%", taxMinor: 144000,
      lines: [{ description: "Deluxe room (room-nights, team offsite)", quantity: 8, unitMinor: 150000 }],
    },
  };

  const sampleDocuments = [
    {
      id: "d0000001-0001-4000-8000-000000000001",
      originalFilename: "office-supplies-invoice.pdf",
      uploadedAt: new Date("2026-10-16T05:42:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.needs_review,
      expense: {
        supplierName: "Office World Supplies",
        documentNumber: "INV-2026-0451",
        issueDate: new Date("2026-10-15"),
        currencyCode: "INR",
        subtotalMinor: 245000,    // ₹2,450.00
        taxMinor: 44100,          // ₹441.00 (18% GST)
        totalMinor: 289100,       // ₹2,891.00
        reviewStatus: ReviewStatus.needs_review,
      },
    },
    {
      id: "d0000001-0002-4000-8000-000000000002",
      originalFilename: "internet-bill-oct.pdf",
      uploadedAt: new Date("2026-10-03T09:15:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.approved,
      expense: {
        supplierName: "FastNet Broadband",
        documentNumber: "FB-1029384",
        issueDate: new Date("2026-10-01"),
        currencyCode: "INR",
        subtotalMinor: 84700,     // ₹847.00
        taxMinor: 15246,          // ₹152.46 (18% GST)
        totalMinor: 99946,        // ₹999.46
        reviewStatus: ReviewStatus.approved,
        approvedByUserId: user.id,
        approvedAt: new Date("2026-10-05"),
      },
    },
    {
      id: "d0000001-0003-4000-8000-000000000003",
      originalFilename: "client-lunch-receipt.pdf",
      uploadedAt: new Date("2026-10-19T13:05:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.needs_review,
      expense: {
        supplierName: "Café Mocha Bistro",
        documentNumber: null,
        issueDate: new Date("2026-10-18"),
        currencyCode: "INR",
        subtotalMinor: 135000,    // ₹1,350.00
        taxMinor: 6750,           // ₹67.50 (5% GST on restaurant)
        totalMinor: 152500,       // ₹1,525.00 — intentional mismatch (should be ₹1,417.50) to demo validation
        reviewStatus: ReviewStatus.needs_review,
      },
    },
    {
      id: "d0000001-0004-4000-8000-000000000004",
      originalFilename: "printer-toner.pdf",
      uploadedAt: new Date("2026-10-20T07:30:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.failed,
      expense: null,
    },
    {
      id: "d0000001-0005-4000-8000-000000000005",
      originalFilename: "courier-charges-sept.pdf",
      uploadedAt: new Date("2026-09-30T11:20:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.approved,
      expense: {
        supplierName: "QuickShip Logistics",
        documentNumber: "QS-2026-7890",
        issueDate: new Date("2026-09-28"),
        currencyCode: "INR",
        subtotalMinor: 45000,     // ₹450.00
        taxMinor: 8100,           // ₹81.00 (18% GST)
        totalMinor: 53100,        // ₹531.00
        reviewStatus: ReviewStatus.approved,
        approvedByUserId: user.id,
        approvedAt: new Date("2026-10-02"),
      },
    },
    {
      id: "d0000001-0006-4000-8000-000000000006",
      originalFilename: "stationery-order-oct.pdf",
      uploadedAt: new Date("2026-10-22T06:10:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.uploaded,
      expense: null,
    },
    {
      id: "d0000001-0007-4000-8000-000000000007",
      originalFilename: "cloud-hosting-invoice-oct.pdf",
      uploadedAt: new Date("2026-10-22T08:45:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.processing,
      expense: null,
    },
    {
      id: "d0000001-0008-4000-8000-000000000008",
      originalFilename: "team-offsite-hotel.pdf",
      uploadedAt: new Date("2026-09-12T10:00:00Z"),
      contentType: "application/pdf",
      status: DocumentStatus.archived,
      expense: {
        supplierName: "Lakeview Residency",
        documentNumber: "LR-88213",
        issueDate: new Date("2026-09-10"),
        currencyCode: "INR",
        subtotalMinor: 1200000,   // ₹12,000.00
        taxMinor: 144000,         // ₹1,440.00 (12% GST)
        totalMinor: 1344000,      // ₹13,440.00
        reviewStatus: ReviewStatus.archived,
      },
    },
  ];

  // Audit events have no natural unique key. To stay idempotent without
  // destroying real history (edits, approvals, exports made in the app), the
  // starting events are only created for demo documents that have none yet.

  for (const doc of sampleDocuments) {
    // Real file in storage (local disk or object storage) so previews and retries work.
    // Deterministic PDF → same bytes/hash on every run; only written once.
    const pdf = makeInvoicePdf(INVOICES[doc.id]!);
    const storageKey = `demo/${doc.id}.pdf`;
    if (!(await storage.exists(storageKey))) await storage.save(storageKey, pdf);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const fileFields = {
      storageKey,
      originalFilename: doc.originalFilename,
      contentType: doc.contentType,
      sizeBytes: pdf.length,
      sha256,
    };

    const createdDoc = await prisma.document.upsert({
      where: { id: doc.id },
      // Keep demo upload dates fixed and point existing demo rows at the real
      // file. Workflow fields (status, expense edits) are left untouched.
      update: { createdAt: doc.uploadedAt, ...fileFields },
      create: {
        createdAt: doc.uploadedAt,
        id: doc.id,
        organizationId: org.id,
        uploadedByUserId: user.id,
        storageKey,
        originalFilename: doc.originalFilename,
        contentType: doc.contentType,
        sizeBytes: pdf.length,
        sha256,
        status: doc.status,
        failureCode: doc.status === DocumentStatus.failed ? "EXTRACTION_TIMEOUT" : null,
        attemptCount:
          doc.status === DocumentStatus.uploaded ? 0 : 1,
      },
    });

    const hasHistory = (await prisma.auditEvent.count({ where: { documentId: createdDoc.id } })) > 0;
    if (!hasHistory) {
      // Create audit event for upload
      await prisma.auditEvent.create({
        data: {
          organizationId: org.id,
          documentId: createdDoc.id,
          actorUserId: user.id,
          eventType: AuditEventType.uploaded,
        },
      });

      // Create expense record if the extraction succeeded
      if (doc.expense) {
        await prisma.expenseRecord.upsert({
          where: { documentId: doc.id },
          update: {},
          create: {
            organizationId: org.id,
            documentId: doc.id,
            ...doc.expense,
          },
        });

        // Audit: extraction completed
        await prisma.auditEvent.create({
          data: {
            organizationId: org.id,
            documentId: createdDoc.id,
            eventType: AuditEventType.extraction_completed,
          },
        });

        // Audit: approved / archived (if applicable)
        if (doc.expense.reviewStatus === ReviewStatus.approved) {
          await prisma.auditEvent.create({
            data: {
              organizationId: org.id,
              documentId: createdDoc.id,
              actorUserId: user.id,
              eventType: AuditEventType.approved,
            },
          });
        } else if (doc.expense.reviewStatus === ReviewStatus.archived) {
          await prisma.auditEvent.create({
            data: {
              organizationId: org.id,
              documentId: createdDoc.id,
              actorUserId: user.id,
              eventType: AuditEventType.archived,
            },
          });
        }
      } else if (doc.status === DocumentStatus.failed) {
        // Audit: extraction failed
        await prisma.auditEvent.create({
          data: {
            organizationId: org.id,
            documentId: createdDoc.id,
            eventType: AuditEventType.extraction_failed,
            after: { failureCode: "EXTRACTION_TIMEOUT" },
          },
        });
      }
    }

    const statusIcon = doc.status === DocumentStatus.approved ? "✅" :
                        doc.status === DocumentStatus.failed ? "❌" : "📝";
    console.log(`${statusIcon} Document: ${doc.originalFilename} (${doc.status})`);
  }

  console.log("\n🎉 Seed complete!");
}

main()
  .catch((e) => {
    console.error("Seed failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
