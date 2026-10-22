import path from "node:path";
import dotenv from "dotenv";

// Load receiptry-api/.env, resolved relative to this file (not the current
// working directory), so the API, the seed script and the Prisma CLI all see
// the same values. The API is a self-contained repo: it never reads files
// outside its own folder.
dotenv.config({
  path: path.resolve(__dirname, "../../.env"),
  quiet: true,
});
