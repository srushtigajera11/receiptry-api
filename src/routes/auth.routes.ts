import { Router } from "express";
import { login, logout, me } from "../controllers/auth.controller.ts";
import { requireAuth } from "../middleware/requireAuth.ts";
import { loginRateLimit } from "../middleware/rate-limit.ts";

const router = Router();

// Brute-force protection: 10 failed attempts per email + IP per 15 min
router.post("/login", loginRateLimit, login);
router.post("/logout", logout);
router.get("/me", requireAuth, me);

export default router;
