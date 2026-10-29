import "./lib/load-env.ts";
import express from "express";
import cors from "cors";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";

import prisma, { pool } from "./lib/prisma.ts";
import authRoutes from "./routes/auth.routes.ts";
import documentsRouter from "./routes/documents.routes.ts";
import exportsRouter from "./routes/exports.routes.ts";

const app = express();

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

app.use(express.json());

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
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 1000 * 60 * 60 * 8, // 8 hours
      path: "/",
    },
  })
);

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", message: "Receiptry API is running" });
});

app.get("/api/health/db", async (_req, res, next) => {
  try {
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

