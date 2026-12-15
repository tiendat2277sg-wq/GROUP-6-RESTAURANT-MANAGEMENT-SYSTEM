import express from "express";
import { applyPromoCode } from "../controllers/promoCodesController.js";
import { resolveUserId, requireUserId } from "../middleware/authMiddleware.js";

const router = express.Router();

/**
 * POST /api/promotions/apply
 * Validates and applies a promotion promo code (signed-in members only).
 */
router.post("/apply", resolveUserId, requireUserId, applyPromoCode);

export default router;
