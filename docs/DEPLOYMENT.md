# Deploying Receiptry

**Target setup:** frontend on **Vercel**, API (+ extraction worker) on **Render**, database on **Neon**, queue on **Upstash Redis**, files on **Cloudflare R2**.

```mermaid
flowchart LR
  B[Browser] -->|pages + /api/*| V[Vercel<br/>Next.js frontend]
  V -->|rewrite /api/* + session cookie| R[Render<br/>Express API + in-process worker]
  B -->|signed PUT / GET URLs| S[(Cloudflare R2<br/>private bucket)]
  R --> N[(Neon Postgres)]
  R <-->|BullMQ| U[(Upstash Redis)]
  R -->|read / write files| S
```

- The browser only ever talks to the Vercel domain (session cookie is first-party) — except for file bytes, which go **directly to/from R2 with short-lived signed URLs** (uploads up to 10 MB never pass through Vercel's ~4.5 MB proxy limit).
- On Render's free plan there are no background workers, so the API runs the worker in-process (the default; `RUN_WORKER_IN_API=true` is also set explicitly in `render.yaml`).

Do the steps in order — Vercel needs the Render URL, and Render/R2 need the Vercel URL.

---

## 1. Neon — production database

Use a **separate database (or Neon branch) for production**, not the one you develop against: the dev database points at files on your local disk, which don't exist in R2.

1. Neon console → your project → **Databases → New database**, e.g. `receiptry_prod` (or create a branch `production`).
2. **Connect** → copy both connection strings for that database:
   - **pooled** (host contains `-pooler`) → `DATABASE_URL`
   - **direct** (no `-pooler`) → `DATABASE_URL_UNPOOLED`

Migrations run automatically when the API starts (`npm run db:deploy` in the start command).

## 2. Upstash — Redis for the queue

1. Use your existing Upstash database (or create one in the same region as Render).
2. **Turn eviction off** (Database → Configuration → Eviction: off). With eviction on, Redis may delete queued jobs under memory pressure — BullMQ warns about this on start.
3. Copy the `rediss://…` URL → `REDIS_URL`.

The worker is tuned for Upstash's free command quota (long-poll 30 s, stalled check 5 min ≈ 180k commands/month idle).

## 3. Cloudflare R2 — file storage

1. Cloudflare dashboard → **R2 → Create bucket**, e.g. `receiptry-uploads`. Keep it **private** (no public access, no custom domain needed).
2. **R2 → Manage API tokens → Create API token**: permission **Object Read & Write**, scoped to this bucket. Copy:
   - Access Key ID → `S3_ACCESS_KEY_ID`
   - Secret Access Key → `S3_SECRET_ACCESS_KEY`
   - S3 endpoint `https://<account-id>.r2.cloudflarestorage.com` → `S3_ENDPOINT`
   - bucket name → `S3_BUCKET`, and `S3_REGION=auto`
3. **Bucket → Settings → CORS policy**: paste [`r2-cors.json`](./r2-cors.json) with your Vercel URL (you can add it after step 5). Browsers need this to `PUT` files directly to R2.
4. Check the credentials from your machine — put the five `S3_*` values in `receiptry-api/.env` temporarily and run:

   ```bash
   npm run storage:check
   ```

   It tests save/read/delete plus the signed upload and download URLs against the real bucket, then cleans up.

## 4. Render — API (+ worker)

1. Push `receiptry-api` to GitHub (already: `srushtigajera11/receiptry-api`).
2. Render dashboard → **New → Blueprint** → select the repo. Render reads [`render.yaml`](../render.yaml):
   - build: `npm ci --include=dev && npm run build` (installs, `prisma generate`)
   - start: `npm run db:deploy && npm start` (migrations, then `node src/server.ts` — Node 24 runs the TypeScript directly)
   - health check: `/api/health`
3. Fill in the secret env vars it asks for: `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `REDIS_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `FRONTEND_URL` (use a placeholder for now, e.g. `https://example.vercel.app`). `SESSION_SECRET` is generated for you.
4. Deploy. When it's live, open `https://<your-service>.onrender.com/api/health` → `{"status":"ok",…}` and `/api/health/db` → `{"status":"ok","database":"reachable"}`.

## 5. Seed the demo data (once)

Render's free plan has no shell, so run the seed from your machine against the **production** database and bucket:

1. Temporarily set in `receiptry-api/.env`: the production `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and the five `S3_*` values.
2. `npm run db:seed` — creates the demo organization, `demo@receiptry.com` / `demo1234`, and 8 demo documents whose synthetic invoice PDFs are uploaded to R2. Safe to run again (it never deletes history).
3. Restore your development `.env`.

> Change the demo password (or remove the demo user) if the deployment is publicly reachable.

## 6. Vercel — frontend

1. Push `receiptry-front` to GitHub (already: `srushtigajera11/receiptry-front`).
2. Vercel → **Add New → Project** → import the repo (framework: Next.js, defaults are fine).
3. **Environment variables** (Production and Preview): `API_URL=https://<your-service>.onrender.com` — needed at build *and* run time (the `/api` rewrite is fixed at build).
4. Deploy and note the URL, e.g. `https://receiptry.vercel.app`.

## 7. Connect the pieces

1. Render → service → Environment: set `FRONTEND_URL` to the Vercel URL → save (redeploys).
2. R2 → bucket CORS: put the Vercel URL in `AllowedOrigins` (keep `http://localhost:3000` only if you also test direct uploads locally).
3. If you add a custom domain on Vercel later, update both places again.

## 8. Smoke test

1. Open the Vercel URL → redirected to `/login` → log in with the demo account.
2. Dashboard lists the 8 demo documents; open one → the PDF preview loads (signed R2 URL).
3. Upload a PDF → *Processing* → *Needs review* within a few seconds (first request after idle can take ~1 min while Render wakes up).
4. Edit a field → Save draft → Approve → Activity shows the edit and approval.
5. Filter/search, then **Export CSV** → opens in a spreadsheet.
6. Log out → `/dashboard` sends you back to `/login`.

## Free-tier behaviour to expect

| Service | What happens |
|---|---|
| Render free | Sleeps after 15 min idle; the next request takes ~30–60 s. The in-process worker sleeps too — queued jobs run when it wakes. |
| Neon free | Scales to zero after ~5 min idle; first query adds a short delay. |
| Upstash free | 500k commands/month — the idle worker uses ~180k. |
| R2 free | 10 GB storage, 1M writes, 10M reads per month; no egress fees. |

## Environment variable reference (API)

| Variable | Required | Example / notes |
|---|---|---|
| `NODE_ENV` | yes | `production` — Secure cookies, minimal `/api/health/db` |
| `DATABASE_URL` | yes | Neon pooled URL |
| `DATABASE_URL_UNPOOLED` | yes | Neon direct URL (migrations) |
| `REDIS_URL` | yes | Upstash `rediss://…` |
| `SESSION_SECRET` | yes | ≥ 32 random chars (Render generates it) |
| `FRONTEND_URL` | yes | Vercel URL |
| `TRUST_PROXY` | yes | `2` (Vercel → Render) |
| `RUN_WORKER_IN_API` | no | Default `true` (worker runs inside the API); `false` only with a separate worker service |
| `EXTRACTOR` | no | Leave unset: open-source OCR runs inside the worker (no API key; ~175 MB extra memory while reading, freed when idle — fits the 512 MB free instance). `mock` only for testing |
| `ALLOW_SIGNUPS` | no | Self-service sign-up is open by default; set `false` to close `/signup` (existing users can still log in) |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | yes | R2 values; without `S3_BUCKET` the API uses local disk (dev only) |

Frontend: only `API_URL`.
