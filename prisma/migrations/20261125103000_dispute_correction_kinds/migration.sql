-- A supplier fixes a wrong invoice with a revised invoice (replaces it) or a
-- credit note (adjusts it): record which. No rows used "corrected" yet.
ALTER TYPE "DisputeResolution" RENAME VALUE 'corrected' TO 'revised_invoice';
ALTER TYPE "DisputeResolution" ADD VALUE 'credit_note' BEFORE 'accepted';
