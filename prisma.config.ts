import "dotenv/config";
import { defineConfig } from "prisma/config";

// Prisma 7 moved the database connection URL out of schema.prisma into this
// config file. The runtime client (src/lib/prisma.ts) connects via the
// `@prisma/adapter-pg` adapter, so this URL is only used by the Prisma CLI
// for migrate / introspection commands.
export default defineConfig({
  schema: "prisma/schema.prisma",
  // Prisma 7 reads the seed command from here (the package.json "prisma" key is ignored)
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    url: process.env.DATABASE_URL!,
  },
});
