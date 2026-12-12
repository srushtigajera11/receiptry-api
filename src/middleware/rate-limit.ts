import { ipKeyGenerator, rateLimit } from "express-rate-limit";

// Brute-force protection for POST /api/auth/login: 10 failed attempts per
// email + client IP per 15 minutes. Successful logins don't count, so a user
// who finally types the right password isn't locked out.
// In-memory store: fine for a single API instance (one Render service). With
// several instances, switch to a Redis store (rate-limit-redis) on Upstash.
export const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 320) : "";
    return `${email}|${ipKeyGenerator(req.ip ?? "unknown")}`;
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: { code: "TOO_MANY_ATTEMPTS", message: "Too many login attempts. Please wait 15 minutes and try again." },
    });
  },
});

// A generous ceiling for the whole API per client IP (scripts, accidental loops).
export const apiRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests. Please slow down." } });
  },
});

// POST /api/auth/demo: each call creates a workspace with seven files, so
// 5 per client IP per hour. Same in-memory caveat as above.
export const demoRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
  handler: (_req, res) => {
    res.status(429).json({
      error: { code: "TOO_MANY_ATTEMPTS", message: "Too many demo workspaces from this network. Please try again in an hour." },
    });
  },
});

// Sign-up abuse protection for POST /api/auth/register: 10 attempts per client
// IP per hour (successful or not), so one client can't mass-create accounts
// or probe which emails are registered. Same in-memory caveat as above.
export const registerRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
  handler: (_req, res) => {
    res.status(429).json({
      error: { code: "TOO_MANY_ATTEMPTS", message: "Too many sign-up attempts. Please try again in an hour." },
    });
  },
});
