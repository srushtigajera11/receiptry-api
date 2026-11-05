import app from "./app.ts";
import prisma from "./lib/prisma.ts";

const PORT = Number(process.env.PORT) || 4000;

const server = app.listen(PORT, () => {
  console.log(`Receiptry API running on port ${PORT}`);
});

// Optional: process extraction jobs inside the API process. For hosts where a
// separate background worker costs extra (e.g. Render's free tier). With a
// dedicated worker service (npm run start:worker), leave this unset.
const runWorkerInApi = process.env.RUN_WORKER_IN_API === "true";
const workerPromise = runWorkerInApi
  ? import("./workers/extraction-worker.ts").then(({ startExtractionWorker }) => startExtractionWorker())
  : null;

// Graceful shutdown (Render/containers send SIGTERM on deploys): stop taking
// requests, let the worker finish its current job, then close connections.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down…`);
  server.close();
  if (workerPromise) {
    const worker = await workerPromise;
    await worker.close();
    const { redisConnection } = await import("./lib/redis.ts");
    await redisConnection.quit().catch(() => {});
  }
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
