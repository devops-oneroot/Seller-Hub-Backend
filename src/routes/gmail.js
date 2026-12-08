// /api/gmail: connected accounts, optional manual re-scan, attachment downloads.
import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { checkInbox, getAttachment, listAccounts, removeAccount } from "../lib/google.js";
import { intervalMinutes, syncAccount } from "../lib/autosync.js";
import { gmailDomain, requireAdmin } from "../lib/session.js";
import { login as hpLogin, status as hpStatus } from "../lib/hyperpure.js";
import { hpIntervalMinutes, syncHyperpure } from "../lib/hpsync.js";
import { jkMatches, jkStatus, setJkTies, syncJupiterKart } from "../lib/jkportal.js";
import { hdfcMatches, mailPayStatus, setHdfcTies, syncMailPayments } from "../lib/mailpay.js";
import { syncBankStatements, bankMailStatus, applyBankMailMatch } from "../lib/bankmail.js";
import { readIntegration } from "../lib/storage.js";

const router = Router();

router.get("/accounts", asyncHandler(async (req, res) => {
  res.json({
    configured: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    intervalMinutes: intervalMinutes(),
    domain: gmailDomain(),
    accounts: await Promise.all((await listAccounts()).map(async (a) => {
      const c = await checkInbox(a.email);
      return { ...a, connected: c.ok, connectionError: c.error, checkedAt: new Date(c.at).toISOString() };
    })),
  });
}));

router.delete("/accounts", requireAdmin, asyncHandler(async (req, res) => {
  if (req.query.email) await removeAccount(req.query.email);
  res.json({ ok: true });
}));

// Syncing is automatic; this forces a re-read now. Body: { email, days? }
router.post("/sync", requireAdmin, asyncHandler(async (req, res) => {
  const { email, days } = req.body || {};
  if (!email) return res.status(400).json({ error: "email is required" });
  res.json(await syncAccount(email, { days }));
}));

// Hyperpure seller portal (POs/GRNs tagged "App").
router.get("/hyperpure", asyncHandler(async (req, res) => res.json({ ...(await hpStatus()), intervalMinutes: hpIntervalMinutes(), payments: (await readIntegration("hyperpure"))?.lastPayments || [] })));
router.post("/hyperpure/sync", requireAdmin, asyncHandler(async (req, res) => {
  if (req.body?.relogin) await hpLogin({ force: true });
  res.json(await syncHyperpure({ all: !!req.body?.all }));
}));

// Jupiter Kart vendor portal (payments per invoice).
router.get("/mailpayments", asyncHandler(async (req, res) => res.json(await mailPayStatus())));
router.post("/mailpayments/sync", requireAdmin, asyncHandler(async (req, res) => res.json(await syncMailPayments({ all: !!req.body?.all }))));
// Bank statements that arrive by email: status + the credits awaiting review, and apply one reviewed match.
router.get("/bankstatements", asyncHandler(async (req, res) => res.json(await bankMailStatus())));
router.post("/bankstatements/sync", requireAdmin, asyncHandler(async (req, res) => res.json(await syncBankStatements({ all: !!req.body?.all }))));
router.post("/bankstatements/apply", requireAdmin, asyncHandler(async (req, res) => res.json(await applyBankMailMatch(req.body?.match || {}))));
router.get("/jupiterkart", asyncHandler(async (req, res) => res.json(await jkStatus())));
router.post("/jupiterkart/sync", requireAdmin, asyncHandler(async (req, res) => res.json(await syncJupiterKart())));
// Matching screen: portal payments with their GRN; POST { ties: { invoice: grnId | "none" | "" } } saves hand-made matches.
// Hyperpure HDFC advices: matches per advice; POST { ties: { utr: [grnIds] | "none" | null } }
router.get("/hdfc/matches", asyncHandler(async (req, res) => res.json(await hdfcMatches())));
router.post("/hdfc/ties", requireAdmin, asyncHandler(async (req, res) => res.json(await setHdfcTies(req.body?.ties || {}))));
router.get("/jupiterkart/matches", asyncHandler(async (req, res) => res.json(await jkMatches())));
router.post("/jupiterkart/ties", requireAdmin, asyncHandler(async (req, res) => res.json(await setJkTies(req.body?.ties || {}))));

router.get("/attachment", asyncHandler(async (req, res) => {
  const { email, messageId, attachmentId } = req.query;
  if (!email || !messageId || !attachmentId) return res.status(400).json({ error: "Missing parameters" });
  const filename = String(req.query.filename || "attachment").replace(/[^\w.\- ]/g, "_");
  const data = await getAttachment(email, messageId, attachmentId);
  res.attachment(filename).type("application/octet-stream").send(data);
}));

export default router;
