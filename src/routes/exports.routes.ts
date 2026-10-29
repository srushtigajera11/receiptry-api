import { Router } from "express";
import { requireAuth } from "../middleware/requireAuth.ts";
import { exportExpensesCsv } from "../controllers/exports.controller.ts";

const router = Router();

router.get("/expenses.csv", requireAuth, exportExpensesCsv);

export default router;
