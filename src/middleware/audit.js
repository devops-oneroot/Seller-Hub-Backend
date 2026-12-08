// Records every successful change (POST/PUT/PATCH/DELETE) made by a signed-in user into the audit log.
// Passwords are never stored; only which action was taken, on what, by whom, when and from where.
import { currentUser } from "../lib/session.js";
import { logAudit } from "../lib/storage.js";

const SECRET = /password|current|confirm|hash|salt|token|secret/i;
const clean = (v, depth = 0) => {
  if (v == null || typeof v !== "object") return typeof v === "string" ? v.slice(0, 200) : v;
  if (depth > 2) return "…";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clean(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET.test(k) ? "••••" : clean(x, depth + 1)]));
};

function describe(req) {
  const p = req.originalUrl.split("?")[0].replace(/\/$/, "");
  if (p === "/api/state") return { action: req.body?.type || "update", details: clean(req.body?.payload || {}) };
  if (p === "/api/session/users" && req.method === "POST") return { action: "user.add", details: clean({ ...req.body }) };
  if (p === "/api/session/users" && req.method === "PUT") return { action: "user.edit", details: clean({ ...req.body, password: req.body?.password ? "changed" : undefined }) };
  if (p === "/api/session/users" && req.method === "DELETE") return { action: "user.remove", details: { email: req.query.email } };
  if (p === "/api/session/users/password") return { action: "user.setPassword", details: { email: req.body?.email } };
  if (p === "/api/session/password") return { action: "password.change", details: {} };
  if (/^\/api\/invoice\/.+\/link$/.test(p)) return { action: "invoice.share", details: { id: decodeURIComponent(p.split("/")[3]) } };
  if (p === "/api/bank/apply") return { action: "bank.apply", details: { matches: (req.body?.matches || []).length } };
  if (p === "/api/gmail/mailpayments/sync") return { action: "mailpayments.sync", details: {} };
  if (p === "/api/gmail/bankstatements/sync") return { action: "bankstatements.sync", details: {} };
  if (p === "/api/gmail/bankstatements/apply") return { action: "bank.apply", details: { grns: (req.body?.match?.grnIds || []).length } };
  if (p === "/api/gmail/jupiterkart/sync") return { action: "jupiterkart.sync", details: {} };
  if (p === "/api/gmail/hdfc/ties") return { action: "hyperpure.match", details: req.body?.ties || {} };
  if (p === "/api/gmail/jupiterkart/ties") return { action: "jupiterkart.match", details: req.body?.ties || {} };
  if (p === "/api/gmail/hyperpure/sync") return { action: "hyperpure.sync", details: clean(req.body || {}) };
  if (p === "/api/gmail/sync") return { action: "gmail.sync", details: clean(req.body || {}) };
  if (p === "/api/gmail/accounts" && req.method === "DELETE") return { action: "gmail.disconnect", details: { email: req.query.email } };
  return null; // login/logout are in the login history instead
}

export function audit(req, res, next) {
  if (req.method === "GET" || req.method === "OPTIONS") return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    const d = describe(req);
    const user = req.user || currentUser(req);
    if (!d || !user) return;
    logAudit({ ...d, email: user.email, name: user.name, ip: req.ip, userAgent: req.get("user-agent") || "" })
      .catch((e) => console.error("[audit] could not record:", e.message));
  });
  next();
}
