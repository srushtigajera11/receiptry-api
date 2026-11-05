// =============================================================================
// Extraction worker process — npm run worker / npm run dev:worker / npm run start:worker
// =============================================================================
// The processing logic lives in workers/extraction-worker.ts so the API can
// also run it in-process (RUN_WORKER_IN_API=true) on hosts without a separate
// worker service.

import "./lib/load-env.ts";
import prisma from "./lib/prisma.ts";
import { redisConnection } from "./lib/redis.ts";
import { startExtractionWorker } from "./workers/extraction-worker.ts";

const worker = startExtractionWorker();

// Finish the current job before exiting (Ctrl+C / container stop)
async function shutdown() {
  console.log("Shutting down worker…");
  await worker.close();
  await redisConnection.quit();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
