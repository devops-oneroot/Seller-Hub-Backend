// /api/bank: upload a bank statement, see which unpaid GRNs each credit pays, then mark the ticked ones paid.
import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { requireAdmin } from "../lib/session.js";
import { readState, apply } from "../lib/db.js";
import { readCredits, proposeMatches } from "../lib/bankstmt.js";

const router = Router();
// Body: { name, file: "data:...;base64,..." }
router.post("/parse", requireAdmin, asyncHandler(async (req, res) => {
  const m = String(req.body?.file || "").match(/^data:[^;]*;base64,(.+)$/);
  if (!m) return res.status(400).json({ error: "Upload a PDF, Excel (.xlsx), CSV or .xls bank statement" });
  const { credits, columns } = await readCredits(Buffer.from(m[1], "base64"), String(req.body?.name || ""), req.body?.password ? String(req.body.password) : "");
  res.json({ columns, credits: proposeMatches(await readState(), credits) });
}));
// Body: { matches: [{ grnIds, date, amount, ref, narration }] }
router.post("/apply", requireAdmin, asyncHandler(async (req, res) => {
  const { result } = await apply("applyBankPayments", { matches: req.body?.matches || [] });
  res.json(result);
}));
export default router;
