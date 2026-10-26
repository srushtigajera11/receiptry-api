
import "./load-env.ts";
// ioredis is CommonJS: from ESM its default import is the whole module object,
// so use the named export, which is the client class itself
import { Redis } from "ioredis";

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error("REDIS_URL is missing from the API environment");
}

export const redisConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});
