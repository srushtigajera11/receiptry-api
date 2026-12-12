# Receiptry — Invoice Review Workbench (API)

Upload invoices and receipts. Receiptry reads them with open-source OCR in a background worker, shows the extracted fields next to the original so a reviewer can check them, records every change and approval in an audit trail, and exports approved expenses as CSV. It is built for Indian invoices by default (INR, GST, GSTIN checks) but works with any currency.

This repository is the **backend**: Express 5 + TypeScript + PostgreSQL + BullMQ.

[![CI](https://github.com/srushtigajera11/receiptry-api/actions/workflows/ci.yml/badge.svg)](https://github.com/srushtigajera11/receiptry-api/actions/workflows/ci.yml)

**Live demo:** [receiptry-front.vercel.app](https://receiptry-front.vercel.app) (click **Open a demo workspace**: no sign-up) · **Frontend:** [receiptry-front](https://github.com/srushtigajera11/receiptry-front) · **Deployment guide:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

![The review screen: the invoice on the left with the total highlighted where it was read, the extracted fields on the right](docs/screenshots/review.png)

---

## What it does

1. **Upload** a PDF, JPG or PNG (up to 10 MB). In production the browser uploads straight to object storage with a signed URL.
2. **Extract**: a background worker reads the supplier, GSTIN, invoice number, date, currency, subtotal, tax and total. Each field gets a confidence score and a note of where on the page it was found.
3. **Review**: the original document is shown next to an editable form. Validation flags missing fields, wrong totals, invalid GSTINs and likely duplicates. Clicking a field highlights where it came from on the page.
4. **Approve or raise a dispute**: approval is checked again on the server and written to the audit trail. If the invoice itself is wrong, you raise it with the supplier instead of editing it.
5. **Export** approved expenses as CSV, with the same filters as the list.

## Highlights

- **Open-source extraction, no paid API.** Digital PDFs are read from their text layer (pdf.js). Photos and scanned PDFs go through Tesseract OCR (tesseract.js, WebAssembly). A rule-based parser then finds the fields, verifies GSTIN checksums and checks that subtotal + tax = total. It runs in the same 512 MB free instance as the API.
- **Safe under retries and double clicks.** Every status change is a status-guarded update inside a transaction, together with its audit event. Idempotency is enforced in Postgres rather than in the queue, so a retried job, a double-clicked button or a crashed worker can't create duplicates or skip a step. A database test races two and then five approvals of the same invoice and checks that exactly one wins, with one audit event ([`workflow.concurrency.test.ts`](src/controllers/workflow.concurrency.test.ts)); it fails when the status guard is removed.
- **Learns from approved invoices.** For a supplier it has seen before (matched by GSTIN, or a near-identical name), Receiptry fills in missing or misread values from that supplier's approved invoices, labels each one "from history", and warns when the tax rate differs from that supplier's usual rate.
- **Disputes handled like real accounts payable.** A supplier's invoice is never edited to make it pass. Receiptry drafts a message to the supplier about the specific problem (for example, a total that doesn't add up). The dispute is closed with a revised invoice, a credit note, acceptance with a reason, or withdrawal, and each step is kept in the history.
- **One-click demo that nobody can break.** `POST /api/auth/demo` creates a private workspace with seven sample invoices in every state, read by the real extractor so the source highlights work, and logs the visitor in. Each workspace is deleted with its files and history after 24 hours.
- **Multi-tenant and secure.** Server-side sessions in Postgres, and every query scoped to the user's organization. File type is checked from the file's bytes, storage keys are opaque, the bucket is private and served only through short-lived signed URLs, and the CSV export is protected against formula injection.

## Architecture

```mermaid
flowchart LR
  B[Browser] -->|pages + /api/*| FE[Next.js · Vercel]
  FE -->|/api rewrite, session cookie| API[Express API · Render]
  B -->|signed PUT / GET| S[(Neon Object Storage)]
  API --> DB[(PostgreSQL · Neon)]
  API -->|enqueue| Q[(Redis · Upstash<br/>BullMQ)]
  Q --> W[Extraction worker]
  W --> DB
  W --> S
  API --> S
```

**Document lifecycle:** `uploaded → processing → needs_review → approved → archived`, plus `failed` (can be retried) and `disputed` (waiting on the supplier).

## Tech stack

Node 24 · Express 5 · TypeScript (ESM, run directly by Node, no build step) · PostgreSQL (Neon) · Prisma 7 · BullMQ + ioredis (Upstash Redis) · tesseract.js + pdf.js + @napi-rs/canvas · AWS SDK v3 (S3-compatible storage) · helmet · express-rate-limit · node:test

## Run locally

Requirements: Node ≥ 22.18 (24 recommended), a PostgreSQL database (e.g. Neon) and a Redis URL (e.g. Upstash).

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL, DATABASE_URL_UNPOOLED, REDIS_URL, SESSION_SECRET
npx prisma generate
npm run db:deploy             # apply migrations
npm run db:seed               # demo organization, user and 8 documents with sample PDFs
npm run dev                   # API + extraction worker on http://localhost:4000
```

Then start the [frontend](https://github.com/srushtigajera11/receiptry-front) and click **Open a demo workspace**, or log in with the seeded `demo@receiptry.com` / `demo1234`. Without `S3_BUCKET`, files are stored in `./uploads`.

To run the worker as a separate process, set `RUN_WORKER_IN_API=false` and run `npm run dev:worker` in a second terminal.

## Scripts

| Script | What it does |
|---|---|
| `dev` / `dev:worker` | API / worker with auto-reload |
| `start` / `start:worker` | Production: `node src/server.ts` / `node src/worker.ts` |
| `build` | `prisma generate` |
| `typecheck` | `tsc --noEmit` |
| `test` | Unit and end-to-end extraction tests (parser rules, digital PDF, receipt photo, scanned PDF). With `TEST_DATABASE_URL` set, also the concurrent-approval tests against that database (they create and delete one throwaway organization) |
| `extract:check -- <file>` | Run the extractor on any PDF/JPG/PNG and print each field, its confidence and the line it came from |
| `db:migrate` / `db:deploy` | Create and apply a migration (development) / apply pending migrations (production) |
| `db:seed` | Demo data (idempotent, never deletes history) |
| `storage:check` | Check the configured storage, including signed URLs |

## API

All routes except `/api/health*` and `/api/auth/login|register|demo|logout` require a session. Errors are returned as `{ "error": { "code", "message" } }`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health`, `/api/health/db` | Liveness / database check |
| POST | `/api/auth/register` · `/login` · `/logout` · GET `/me` | Sign-up (new organization + owner) and session auth |
| POST | `/api/auth/demo` | One-click demo: a private workspace with sample invoices, deleted after 24 h (5 per IP per hour; off with `ALLOW_DEMO=false`) |
| GET | `/api/documents` | List with `page`, `limit`, `status`, `search`, `dateFrom`, `dateTo`, `minAmount`, `maxAmount` |
| POST | `/api/documents` | Multipart upload (field `file`) |
| POST | `/api/documents/uploads` · `/uploads/complete` | Direct-to-storage upload: signed PUT URL + ticket, then confirm |
| GET | `/api/documents/:id` | Detail: expense, validation issues, duplicates, allowed actions, audit events |
| GET | `/api/documents/:id/pages/:page` | One PDF page as PNG (for source highlights) |
| GET | `/api/documents/:id/file` | Original file (stream, or redirect to a signed URL) · `?download=1` |
| POST | `/api/documents/:id/process` | Start or retry extraction (idempotent) |
| PATCH | `/api/documents/:id/record` | Save edited fields (audited) |
| POST | `/api/documents/:id/approve` | Approve (validated again); `{ exceptionReason }` approves a total mismatch as printed |
| POST | `/api/documents/:id/archive` · `/restore` | Archive (optionally as a duplicate) / undo |
| POST | `/api/documents/:id/disputes` · `/disputes/resolve` | Raise with the supplier / resolve (`revised_invoice`, `credit_note`, `accepted`, `withdrawn`) |
| POST | `/api/documents/:id/duplicates/dismiss` | Mark as "not a duplicate" |
| POST | `/api/documents/:id/reopen` | Owner only: approved → review, with a reason |
| DELETE | `/api/documents/:id` | Delete; only allowed for documents never approved or disputed |
| GET | `/api/exports/expenses.csv` | CSV of approved, non-archived expenses (same filters as the list) |

## Project structure

```
src/
  server.ts, worker.ts   Entry points (the API can also run the worker in-process)
  app.ts                 Express app: security headers, sessions, routes, errors
  routes/ controllers/   HTTP layer
  services/              Shared logic: idempotent enqueue, upload registration, supplier memory, demo workspaces
  workers/               Extraction worker
  extraction/            Extractor interface, OCR extractor (reader, Tesseract engine, parser), mock
  storage/               StorageAdapter: local disk or S3-compatible
  lib/                   Validation, filters, disputes, GSTIN, CSV, file type, expense fields, demo contents (+ tests)
prisma/                  Schema, migrations, seed
scripts/                 storage-check, extract-check
```

## Limitations

- Extraction is rule-based OCR: very accurate on digital PDFs, good on clear photos and scans, weak on handwriting and crumpled or angled photos (those become low-confidence drafts to finish by hand). English text only. Another engine can be added by implementing the `Extractor` interface.
- OCR runs on the API server: about 1–3 s per photo and about 175 MB of extra memory while active.
- On free hosting the API sleeps after 15 minutes idle, so the first request can take up to a minute.
- Rate limiting is in memory (single instance), and amount filters assume currencies with 2 decimal places.
- Extraction accuracy hasn't been measured on a set of real invoices yet; the tests use synthetic documents.
