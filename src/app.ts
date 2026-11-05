import "./lib/load-env.ts";
import express from "express";
import cors from "cors";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import helmet from "helmet";

import prisma, { pool } from "./lib/prisma.ts";
import authRoutes from "./routes/auth.routes.ts";
import documentsRouter from "./routes/documents.routes.ts";
import exportsRouter from "./routes/exports.routes.ts";
import { apiRateLimit } from "./middleware/rate-limit.ts";

const app = express();
const isProduction = process.env.NODE_ENV === "production";

// Behind proxies (Render's load balancer, and Vercel's rewrite in front of
// it), req.ip / req.secure must come from X-Forwarded-* headers. TRUST_PROXY
// is the number of proxy hops: 1 = Render only, 2 = Vercel → Render.
const trustProxy = Number(process.env.TRUST_PROXY ?? (isProduction ? 1 : 0));
if (trustProxy > 0) app.set("trust proxy", trustProxy);

// Security headers for a JSON API. CSP, COOP and Origin-Agent-Cluster are off:
// they only matter for HTML pages (none are served here), and on the streamed
// PDF (local storage) they made the browser's PDF viewer render a blank frame
// in the preview iframe (verified: blank with them, renders without).
app.use(helmet({ contentSecurityPolicy: false, crossOriginOpenerPolicy: false, originAgentCluster: false }));
app.disable("x-powered-by");

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("SESSION_SECRET must be configured with at least 32 characters.");
}

const PgSession = connectPgSimple(session);

app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    credentials: true,
  })
);

app.use(express.json({ limit: "100kb" }));
app.use("/api", apiRateLimit);

app.use(
  (
    error: Error & { status?: number; type?: string },
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (error.type === "entity.parse.failed") {
      console.error("Invalid JSON received:", error.message);

      return res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Request body contains invalid JSON.",
        },
      });
    }

    next(error);
  }
);

app.use(
  session({
    name: "connect.sid",
    store: new PgSession({
      pool,
      tableName: "user_sessions",
      // Created by the Prisma migration `add_user_sessions`, not at runtime
      createTableIfMissing: false,
    }),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    // Trust X-Forwarded-Proto so the Secure cookie is set behind the proxy
    proxy: trustProxy > 0,
    cookie: {
      httpOnly: true,
      secure: isProduction,
      sameSite: "lax",
      maxAge: 1000 * 60 * 60 * 8, // 8 hours
      path: "/",
    },
  })
);

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", message: "Receiptry API is running" });
});

// Database check. Public, so in production it only says "reachable" —
// record counts are shown in development only.
app.get("/api/health/db", async (_req, res, next) => {
  try {
    if (isProduction) {
      await prisma.$queryRaw`SELECT 1`;
      return res.json({ status: "ok", database: "reachable" });
    }
    const [organizations, users, documents] = await Promise.all([
      prisma.organization.count(),
      prisma.user.count(),
      prisma.document.count(),
    ]);

    res.json({
      status: "ok",
      counts: { organizations, users, documents },
    });
  } catch (error) {
    next(error);
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/documents", documentsRouter);
app.use("/api/exports", exportsRouter);

// Centralized error handler: don't expose internal errors to clients.
app.use(
  (
    error: Error,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    console.error("API request failed:", error.message);

    res.status(500).json({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected server error occurred.",
      },
    });
  }
);

export default app;

