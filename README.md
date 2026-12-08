# Receiptry API

Backend for **Receiptry — Invoice Review Workbench**: upload invoices and receipts, extract their fields in a background worker, review and correct them side by side with the original, approve them with a full audit trail, and export approved expenses as CSV.

Frontend: [receiptry-front](https://github.com/srushtigajera11/receiptry-front) · Deployment: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

## Architecture

```mermaid
flowchart LR
  FE[Next.js frontend] -->|/api/* rewrite, session cookie| API[Express API]
  API --> DB[(PostgreSQL · Neon)]
  API -->|enqueue| Q[(Redis · Upstash<br/>BullMQ)]
  Q --> W[Extraction worker]
  W --> DB
  API <--> S[(Object storage · Neon<br/>or local disk)]
  W --> S
```

**Document lifecycle:** `uploaded → processing → needs_review → approved → archived` (or `failed`, retryable; `disputed` while waiting on the supplier). Every transition is a status-guarded database update and writes an audit event, so retries, double clicks and stalled jobs can't create duplicates.

## Features

- **Auth & tenancy** — email/password (bcrypt), server-side sessions in Postgres, every query scoped to the user's organization; login rate limiting
- **Uploads** — PDF/JPG/PNG ≤ 10 MB, type detected from the file bytes, SHA-256 duplicate warning, opaque storage keys; multipart (local) or **direct-to-storage with signed URLs** (production)
- **Extraction (open source, no paid API)** — digital PDFs are read from their text layer (pdf.js); photos and scanned PDFs go through **Tesseract OCR** (tesseract.js, WebAssembly, English model bundled). A rule-based parser then finds supplier, **GSTIN (checksum-verified)**, invoice number, date (day-first, month names), currency, subtotal, tax (CGST + SGST + IGST…) and total, gives every field a 0–1 confidence and the line it came from, and cross-checks subtotal + tax = total. Anything unsure is flagged for the reviewer
- **Supplier memory (learns from corrections)** — a new document from a supplier seen before (matched by checksum-valid GSTIN, or a name within OCR-slip distance) is corrected from the organization's **approved** invoices: the approved spelling of the name, a missing/garbled GSTIN, a guessed currency. Every filled value is labelled "from history" with what the page actually said, and the review screen warns when the tax rate differs from the supplier's usual one. No extra table: the memory is the approved history itself
- **Click-to-source** — every extracted value keeps where it was read on the page (pdf.js text positions / Tesseract word boxes, per column, EXIF-rotated photos handled). `GET /api/documents/:id` returns these `source.regions` (never the raw extraction payload), and `GET /api/documents/:id/pages/:n` renders a PDF page to PNG so the review screen can draw highlights over it
- **Processing** — BullMQ queue + worker, pluggable `Extractor` (`EXTRACTOR=ocr` default, `mock` for offline work), retries with backoff, idempotent retry endpoint, crash recovery
- **Review** — validation rules (missing fields, currency, negative amounts, subtotal + tax ≠ total, low confidence, invalid GSTIN checksum, unusual tax rate for the supplier, duplicates), field editing with before/after audit
- **Approval & archive** — server re-validation, transactional state changes, audit timeline
- **Exceptions, handled like real accounts payable** — a supplier's invoice is never edited to look right. A misread scan is corrected in review; a mistake *in the invoice* is **raised with the supplier**: Receiptry drafts the message from the detected problem (e.g. "subtotal ₹17,550 + tax ₹3,159 = ₹20,709, but the total shows ₹20,959"), the reviewer sends it from their own mail app, and the invoice waits as **Waiting on supplier**. It's resolved by linking the supplier's **revised invoice** (replaces it; the original is closed and never exported) or **credit note** (adjusts it; both kept, linked), by **accepting it as printed** with a reason, or by withdrawing. A total that doesn't add up can also be **approved with an exception** (reason required, stored, exported); missing fields still block. Every step is in the history and the export (`approval_note`, `document_role`, `related_document_id`)
- **Undoing mistakes** — duplicates can be archived as a duplicate or marked "not a duplicate" (both documents); archive can be **restored**; an owner can **reopen** an approved invoice with a reason; only documents that never became financial records can be **deleted** (never approved — even if reopened since — and not part of a dispute)
- **Search & export** — filters (supplier/file/number, dates, amounts, status) shared by the list and a streamed **CSV export** with RFC 4180 escaping and formula-injection protection

## Tech stack

Node 24 · Express 5 · TypeScript (ESM, run natively by Node) · tesseract.js + pdf.js + @napi-rs/canvas (OCR) · node:test · Prisma 7 + `@prisma/adapter-pg` · PostgreSQL (Neon) · BullMQ + ioredis (Upstash) · AWS SDK v3 (Neon Object Storage) · multer · helmet · express-rate-limit

## Getting started

Requirements: Node ≥ 22.18 (24 recommended), a Postgres database (Neon), a Redis URL (Upstash).

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL(_UNPOOLED), REDIS_URL, SESSION_SECRET
npx prisma generate
npm run db:deploy             # apply migrations
npm run db:seed               # demo org, user and 8 documents with sample PDFs
```

Start the API. It also runs the extraction worker, so one terminal is enough:

```bash
npm run dev            # API + extraction worker on http://localhost:4000 (reloads on change)
```

To run the worker as its own process instead, set `RUN_WORKER_IN_API=false` and start `npm run dev:worker` in a second terminal.

Demo login: `demo@receiptry.com` / `demo1234`. Without `S3_BUCKET` files are stored in `./uploads`.

## Scripts

| Script | What it does |
|---|---|
| `dev` / `dev:worker` | API / worker with auto-reload (tsx) |
| `start` / `start:worker` | Production: `node src/server.ts` / `node src/worker.ts` |
| `build` | `prisma generate` |
| `typecheck` | `tsc --noEmit` |
| `test` | Unit + end-to-end extraction tests (`node --test`; parser rules, digital PDF, receipt photo, scanned PDF) |
| `extract:check -- <file>` | Run the extractor on any PDF/JPG/PNG locally and print each field, its confidence and the line it came from |
| `db:migrate` | Create + apply a migration (development) |
| `db:deploy` | Apply pending migrations (production) |
| `db:seed` | Demo data (idempotent, never deletes history) |
| `storage:check` | Verify the configured storage incl. signed URLs |

## API

All routes except `/api/health*` and `/api/auth/login|register|logout` require a session. Errors use `{ "error": { "code", "message" } }`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health`, `/api/health/db` | Liveness / database check |
| POST | `/api/auth/login` · `/logout` · GET `/me` | Session auth |
| POST | `/api/auth/register` | Self-service sign-up: `{ organizationName, email, password }` → new organization + owner, logged in (201). 400 with `fields`, 409 `EMAIL_TAKEN`, 403 when `ALLOW_SIGNUPS=false`; 10 attempts / IP / hour |
| GET | `/api/documents` | List with `page`, `limit`, `status`, `search`, `dateFrom`, `dateTo`, `minAmount`, `maxAmount`; returns `statusCounts` |
| POST | `/api/documents` | Multipart upload (field `file`) |
| POST | `/api/documents/uploads` · `/uploads/complete` | Direct-to-storage upload: signed PUT URL + ticket, then confirm |
| GET | `/api/documents/:id` | Detail: metadata, expense, validation issues, duplicates, audit events |
| GET | `/api/documents/:id/pages/:page` | One PDF page as PNG (for source highlights; org-scoped, cached 5 min) |
| GET | `/api/documents/:id/file` | Original file (stream, or redirect to a signed URL) · `?download=1` |
| POST | `/api/documents/:id/process` | Start / retry extraction (idempotent) |
| PATCH | `/api/documents/:id/record` | Save edited fields (audited) |
| POST | `/api/documents/:id/approve` | Approve (re-validated); `{ exceptionReason }` approves a total mismatch as printed |
| POST | `/api/documents/:id/archive` · `/restore` | Archive (`{ reason: "duplicate", duplicateOfDocumentId }` optional) / undo it |
| POST | `/api/documents/:id/disputes` | Raise with the supplier `{ subject, message, supplierEmail? }` → `disputed` |
| POST | `/api/documents/:id/disputes/resolve` | `{ resolution: revised_invoice \| credit_note \| accepted \| withdrawn, note?, correctionDocumentId? }` |
| POST | `/api/documents/:id/duplicates/dismiss` | "Not a duplicate" `{ documentIds }` (both ways, audited) |
| POST | `/api/documents/:id/reopen` | Owner only: approved → review `{ reason }` |
| DELETE | `/api/documents/:id` | Permanent delete, only for documents that were never approved or disputed |
| GET | `/api/exports/expenses.csv` | CSV of approved, non-archived expenses (same filters) |

## Project structure

```
src/
  server.ts            HTTP server (+ optional in-process worker, graceful shutdown)
  worker.ts            Worker process entry
  app.ts               Express app: security headers, sessions, routes, errors
  routes/ controllers/ HTTP layer
  services/            processing (idempotent enqueue), uploads (register document)
  workers/             extraction worker
  extraction/          Extractor interface, OcrExtractor (ocr/: document reader, Tesseract engine, invoice parser + tests), MockExtractor
  storage/             StorageAdapter: local disk / S3-compatible (Neon Object Storage)
  lib/                 prisma, redis, validation, document filters, CSV, file type, sample PDFs
prisma/                schema, migrations, seed
scripts/               storage-check, extract-check
```

## Security notes

- Session cookie `HttpOnly`, `SameSite=Lax`, `Secure` in production (proxy-aware via `TRUST_PROXY`)
- Login rate limit (10 failed attempts per email + IP per 15 min) and a global per-IP limit
- File type from magic bytes; sanitized display names; opaque keys; private bucket with 5–10 min signed URLs
- `extractionPayload` is never returned to clients; CSV cells starting with `= + - @` are neutralized

## Limitations

- Extraction is rule-based OCR: very good on digital PDFs, good on clear photos/scans, weak on handwriting, crumpled or angled photos (those become low-confidence drafts to complete by hand). English text only. Any other engine (a local vision model, a cloud API) can implement the `Extractor` interface
- OCR runs on the API server: ~1–3 s per photo, ~175 MB extra memory while active (measured), freed after 3 idle minutes — fits a 512 MB instance alongside the API
- One organization per user in the UI; rate limiting is in-memory (single instance)
- Amount filters assume 2-decimal currencies
