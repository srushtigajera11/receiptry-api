// =============================================================================
// Receiptry API — Main Server
// =============================================================================
// This is the entry point for the Express API. It sets up middleware,
// connects to the database, and registers route handlers.
// =============================================================================

import "./lib/load-env";
import express from "express";
import cors from "cors";
import prisma from "./lib/prisma";

const app = express();

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use(cors({ origin: process.env.FRONTEND_URL }));
app.use(express.json());

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Health check — verifies the API is running
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", message: "Receiptry API is running" });
});

// Database check — verifies Prisma can talk to PostgreSQL
// (We'll remove this in production; it's here for Day 1 verification)
app.get("/api/health/db", async (_req, res) => {
  try {
    const orgCount = await prisma.organization.count();
    const userCount = await prisma.user.count();
    const docCount = await prisma.document.count();
    res.json({
      status: "ok",
      counts: {
        organizations: orgCount,
        users: userCount,
        documents: docCount,
      },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Database connection failed",
    });
  }
});

// ---------------------------------------------------------------------------
// Start the server
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 4000;

app.listen(PORT, () => {
  console.log(`🚀 Receiptry API is running on http://localhost:${PORT}`);
  console.log(`📋 Health check: http://localhost:${PORT}/api/health`);
  console.log(`🗄️  DB check:     http://localhost:${PORT}/api/health/db`);
});
