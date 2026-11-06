import { Router } from "express";
import { login, logout, me, register } from "../controllers/auth.controller.ts";
import { requireAuth } from "../middleware/requireAuth.ts";
import { loginRateLimit, registerRateLimit } from "../middleware/rate-limit.ts";

const router = Router();

// Brute-force protection: 10 failed attempts per email + IP per 15 min
router.post("/login", loginRateLimit, login);
// Self-service sign-up (new organization + owner); 10 attempts per IP per hour.
// Closed when ALLOW_SIGNUPS=false.
router.post("/register", registerRateLimit, register);
router.post("/logout", logout);
router.get("/me", requireAuth, me);

export default router;
