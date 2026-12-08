// /api/orders: read a buyer's requirement-sheet screenshot into rows (the user checks them before saving).
import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { readSheet } from "../lib/ordersheet.js";

const router = Router();
router.post("/parse", asyncHandler(async (req, res) => {
  const m = String(req.body?.image || "").match(/^data:image\/(png|jpe?g|webp|bmp);base64,(.+)$/);
  if (!m) return res.status(400).json({ error: "Upload a PNG or JPG screenshot" });
  const { items } = await readSheet(Buffer.from(m[2], "base64"));
  res.json({ items });
}));
export default router;
