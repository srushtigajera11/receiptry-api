
import "./load-env.ts";
import { Redis } from "ioredis"; // named export — see lib/redis.ts

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error("REDIS_URL is missing from the API .env file");
}

const redis = new Redis(redisUrl);

try {
  const result = await redis.ping();
  console.log("Redis connection successful:", result);
} catch (error) {
  console.error("Redis connection failed:", error);
  process.exitCode = 1;
} finally {
  await redis.quit();
}
