-- CreateEnum
CREATE TYPE "DisputeResolution" AS ENUM ('corrected', 'accepted', 'withdrawn');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditEventType" ADD VALUE 'dispute_raised';
ALTER TYPE "AuditEventType" ADD VALUE 'dispute_resolved';
ALTER TYPE "AuditEventType" ADD VALUE 'duplicate_dismissed';
ALTER TYPE "AuditEventType" ADD VALUE 'restored';
ALTER TYPE "AuditEventType" ADD VALUE 'reopened';

-- AlterEnum
ALTER TYPE "DocumentStatus" ADD VALUE 'disputed';

-- AlterEnum
ALTER TYPE "ReviewStatus" ADD VALUE 'disputed';

-- AlterTable
ALTER TABLE "documents" ADD COLUMN     "not_duplicate_of" UUID[] DEFAULT ARRAY[]::UUID[];

-- AlterTable
ALTER TABLE "expense_records" ADD COLUMN     "approval_note" VARCHAR(500);

-- CreateTable
CREATE TABLE "disputes" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "raised_by_user_id" UUID NOT NULL,
    "supplier_name" VARCHAR(255),
    "supplier_email" VARCHAR(320),
    "subject" VARCHAR(255) NOT NULL,
    "message" TEXT NOT NULL,
    "raised_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolution" "DisputeResolution",
    "resolution_note" VARCHAR(500),
    "resolved_by_user_id" UUID,
    "resolved_at" TIMESTAMP(3),
    "correction_document_id" UUID,

    CONSTRAINT "disputes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_disputes_document" ON "disputes"("document_id", "raised_at");

-- CreateIndex
CREATE INDEX "idx_disputes_org_open" ON "disputes"("organization_id", "resolved_at");

-- CreateIndex
CREATE INDEX "idx_disputes_correction" ON "disputes"("correction_document_id");

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_correction_document_id_fkey" FOREIGN KEY ("correction_document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_raised_by_user_id_fkey" FOREIGN KEY ("raised_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_resolved_by_user_id_fkey" FOREIGN KEY ("resolved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
