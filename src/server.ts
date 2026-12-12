import app from "./app.ts";
import prisma from "./lib/prisma.ts";

const PORT = Number(process.env.PORT) || 4000;

const server = app.listen(PORT, () => {
  console.log(`Receiptry API running on port ${PORT}`);
});

// Process extraction jobs inside the API process by default, so `npm run dev`
// alone is enough and Render's free tier (no background workers) works. With
// a dedicated worker service (npm run start:worker), set RUN_WORKER_IN_API=false.
const runWorkerInApi = process.env.RUN_WORKER_IN_API?.trim().toLowerCase() !== "false";
const workerPromise = runWorkerInApi
  ? import("./workers/extraction-worker.ts").then(({ startExtractionWorker }) => startExtractionWorker())
  : null;

// Delete expired one-click demo workspaces: once at start, then hourly.
// /api/auth/demo also tidies up, so a sleeping free instance catches up on wake.
function cleanUpDemos() {
  import("./services/demo-workspaces.ts")
    .then(({ deleteExpiredDemoWorkspaces }) => deleteExpiredDemoWorkspaces())
    .then((count) => { if (count > 0) console.log(`Deleted ${count} expired demo workspace(s)`); })
    .catch((error) => console.error("Demo clean-up failed:", (error as Error).message));
}
cleanUpDemos();
const demoCleanUp = setInterval(cleanUpDemos, 60 * 60 * 1000);
demoCleanUp.unref();

// Graceful shutdown (Render/containers send SIGTERM on deploys): stop taking
// requests, let the worker finish its current job, then close connections.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — shutting down…`);
  server.close();
  clearInterval(demoCleanUp);
  if (workerPromise) {
    const worker = await workerPromise;
    await worker.close();
    const { shutdownOcr } = await import("./extraction/ocr/ocr-engine.ts");
    await shutdownOcr();
    const { redisConnection } = await import("./lib/redis.ts");
    await redisConnection.quit().catch(() => {});
  }
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
