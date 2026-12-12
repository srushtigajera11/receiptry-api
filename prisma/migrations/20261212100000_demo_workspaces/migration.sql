-- One-click demo workspaces: an organization with an expiry time is a demo,
-- deleted with all its data once the time has passed. Real organizations keep NULL.
ALTER TABLE "organizations" ADD COLUMN "demo_expires_at" TIMESTAMP(3);

CREATE INDEX "idx_organizations_demo_expires" ON "organizations"("demo_expires_at");
