import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

const { Pool } = pg;

// Runtime traffic goes through Neon's *pooled* URL (hostname has `-pooler`).
// The Prisma CLI uses DATABASE_URL_UNPOOLED instead — see prisma.config.ts.
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not set in the environment");
}

// Exported so the session store (connect-pg-simple) shares this one pool
export const pool = new Pool({
  connectionString,
  // node-postgres ignores `channel_binding=require` in the URL; this enables
  // SCRAM-SHA-256-PLUS when the server offers it (Neon does, over TLS)
  enableChannelBinding: true,
});

const adapter = new PrismaPg(pool);

const prisma = new PrismaClient({
  adapter,
  log:
    process.env.NODE_ENV === "development"
      ? ["query", "warn", "error"]
      : ["warn", "error"],
});

export default prisma;
