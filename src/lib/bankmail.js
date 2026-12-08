// Reads bank statements that arrive by email (e.g. the Axis ...8823 account scheduled from Axis Neo) and records
// the credits. A credit that matches exactly one unpaid GRN is marked paid on its own; anything less certain
// (a credit covering several GRNs, no match, or no buyer in the narration) is kept in `pending` for review on
// the GRN page's bank-match screen. Run from mailpay.js on the same 2-hour timer, and on demand from the route.
import { listAccounts, searchMessageIds, getMessage, getAttachment } from "./google.js";
import { readState, apply, DATA_FROM } from "./db.js";
import { readIntegration, writeIntegration } from "./storage.js";
import { readCredits, proposeMatches } from "./bankstmt.js";

const ID = "bankstatements";
// Statement emails: Axis senders by default; override with BANK_STATEMENT_QUERY for another bank.
const QUERY = () => process.env.BANK_STATEMENT_QUERY ||
  '(from:axis.bank.in OR from:axisbank.com) (subject:statement OR subject:"account statement") has:attachment';
const STMT_FILE = /\.(pdf|xlsx|xls|csv)$/i;
const password = () => process.env.AXIS_STATEMENT_PASSWORD || "";
// One stable key per credit, so the same credit is never applied twice across runs.
const creditKey = (c) => (c.ref ? `ref:${c.ref}` : `dan:${c.date}|${Math.round(c.amount * 100)}|${c.narration.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24)}`);

// Reads a statement email: every credit from each statement attachment it carries.
async function creditsFromEmail(inbox, id) {
  const m = await getMessage(inbox, id);
  const out = [];
  for (const a of (m.attachments || []).filter((x) => STMT_FILE.test(x.filename || ""))) {
    try {
      const { credits } = await readCredits(await getAttachment(inbox, id, a.id), a.filename, password());
      for (const c of credits) out.push(c);
    } catch { /* unreadable / wrong-password / summary-only attachment: skip it */ }
  }
  return { credits: out, subject: m.subject || "", date: m.date };
}

const running = (globalThis.__bankMailRunning ||= { on: false });

// all: re-read every statement email, not only new ones.
export async function syncBankStatements({ all = false } = {}) {
  if (running.on) return { skipped: "already running" };
  running.on = true;
  const startedAt = new Date().toISOString();
  const st = (await readIntegration(ID)) || {};
  const seen = all ? {} : { ...(st.seen || {}) };
  const applied = { ...(st.applied || {}) }; // creditKey -> { grnIds, date, amount }
  try {
    const inboxes = (await listAccounts()).map((a) => a.email);
    let emails = 0, errors = 0;
    const credits = [];
    for (const inbox of inboxes) {
      for (const id of await searchMessageIds(inbox, QUERY(), 500).catch(() => [])) {
        if (seen[id]) { credits.push(...seen[id]); continue; }
        try { const { credits: cs } = await creditsFromEmail(inbox, id); seen[id] = cs; credits.push(...cs); emails++; }
        catch { errors++; }
      }
    }
    // One credit per key, only on/after the cutoff, and not one we have already applied.
    const uniq = new Map();
    for (const c of credits) { if (c.date >= DATA_FROM) uniq.set(creditKey(c), c); }
    const fresh = [...uniq.entries()].filter(([k]) => !applied[k]).map(([, c]) => c);

    // Propose matches against the current GRNs, then split: unambiguous single-GRN credits are applied now.
    const proposed = proposeMatches(await readState(), fresh);
    const autoMatches = [], pending = [];
    for (const row of proposed) {
      const k = creditKey(row);
      if (row.status === "match" && row.grns.length === 1) autoMatches.push({ key: k, grnIds: [row.grns[0].id], date: row.date, ref: row.ref || "", narration: row.narration, amount: row.amount });
      else pending.push(row);
    }
    let marked = 0;
    if (autoMatches.length) {
      ({ result: { marked } } = await apply("applyBankPayments", { matches: autoMatches }));
      for (const m of autoMatches) applied[m.key] = { grnIds: m.grnIds, date: m.date, amount: m.amount };
    }
    const lastResult = { statements: emails, errors, credits: uniq.size, autoApplied: autoMatches.length, marked, pending: pending.length };
    await writeIntegration(ID, { ...(await readIntegration(ID)), seen, applied, pending, lastSync: startedAt, lastResult, lastError: "" });
    console.log(`[bankmail] ${emails} new statement mails · ${autoMatches.length} auto-applied (${marked} GRNs) · ${pending.length} to review`);
    return lastResult;
  } catch (e) {
    await writeIntegration(ID, { ...st, lastError: e.message, lastErrorAt: new Date().toISOString() }).catch(() => {});
    throw e;
  } finally { running.on = false; }
}

// Status + the credits still awaiting review (for the GRN page).
export async function bankMailStatus() {
  const s = (await readIntegration(ID)) || {};
  return { lastSync: s.lastSync || null, lastResult: s.lastResult || null, lastError: s.lastError || "", statementsRead: Object.keys(s.seen || {}).length, pending: s.pending || [] };
}

// Apply a reviewed match from the pending list: { grnIds, date, ref, narration, amount }. Then drop it from pending.
export async function applyBankMailMatch(match) {
  const { result } = await apply("applyBankPayments", { matches: [match] });
  const st = (await readIntegration(ID)) || {};
  const applied = { ...(st.applied || {}) };
  const key = match.ref ? `ref:${match.ref}` : `dan:${match.date}|${Math.round((+match.amount || 0) * 100)}|${String(match.narration || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24)}`;
  applied[key] = { grnIds: match.grnIds, date: match.date, amount: +match.amount || 0 };
  const pending = (st.pending || []).filter((p) => (p.ref ? `ref:${p.ref}` : `dan:${p.date}|${Math.round(p.amount * 100)}|${p.narration.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24)}`) !== key);
  await writeIntegration(ID, { ...st, applied, pending });
  return result;
}
