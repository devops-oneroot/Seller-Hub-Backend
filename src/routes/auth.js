// /api/auth/google: "Connect Gmail" sign-in flow.
import { Router } from "express";
import { randomBytes } from "crypto";
import { appUrl, assertConfigured, authUrl, exchangeCode, saveAccount } from "../lib/google.js";
import { gmailAllowed, gmailDomain, requireAdmin } from "../lib/session.js";
import { logAudit } from "../lib/storage.js";
import { syncAccount } from "../lib/autosync.js";

const router = Router();
const cookie = (req, name) => (req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.[1];

router.get("/google", requireAdmin, (req, res) => {
  try { assertConfigured(); } catch (e) { return res.redirect(`${appUrl()}/gmail?error=${encodeURIComponent(e.message)}`); }
  const state = randomBytes(16).toString("hex");
  res.cookie("g_oauth_state", state, { httpOnly: true, sameSite: "lax", maxAge: 600_000 });
  res.redirect(authUrl(state));
});

router.get("/google/callback", async (req, res) => {
  const back = (q) => res.redirect(`${appUrl()}/gmail?${q}`);
  if (req.query.error) return back(`error=${encodeURIComponent(req.query.error)}`);
  if (!req.query.state || req.query.state !== cookie(req, "g_oauth_state")) return back("error=" + encodeURIComponent("Sign-in expired, please try again"));
  try {
    const acc = await exchangeCode(req.query.code);
    if (!gmailAllowed(acc.email)) return back("error=" + encodeURIComponent(`Only @${gmailDomain()} inboxes can be connected (you used ${acc.email})`));
    // Several inboxes can be connected; each one is read automatically. Reconnecting an inbox just refreshes its sign-in.
    await saveAccount({ ...acc, connectedAt: new Date().toISOString(), connectedBy: req.user.email });
    logAudit({ action: "gmail.connect", details: { email: acc.email }, email: req.user.email, name: req.user.name, ip: req.ip, userAgent: req.get("user-agent") || "" }).catch(() => {});
    syncAccount(acc.email).catch(() => {}); // first sync starts now, in the background
    res.clearCookie("g_oauth_state");
    back(`connected=${encodeURIComponent(acc.email)}`);
  } catch (e) {
    back(`error=${encodeURIComponent(e.message)}`);
  }
});

export default router;
