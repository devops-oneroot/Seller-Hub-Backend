// Reads buyers' payment emails from the connected Gmail inboxes and marks the matching GRNs paid,
// the same way the Jupiter Kart portal import does. Read-only on Gmail.
// Rule (from the business): if a payment receipt/advice in the mail says a bill was paid, the GRN is paid,
// even when the amount is less than the GRN amount (deductions, TDS). The shortfall is still shown on the GRN.
//   Hyperpure:   "Payment confirmation for purchase order" (noreply@hyperpure.com): table of GRN / invoice / date / amount / UTR
//   Jupiter Kart: "Notification of payment success." (Zoho Books): bills paid + UTR, per-bill amounts in the PDF
import { listAccounts, searchMessageIds, getMessage } from "./google.js";
import { readIntegration, writeIntegration } from "./storage.js";
import { apply, DATA_FROM, readState } from "./db.js";
import { BUYERS, ninjacartAdviceRows, sheetRows } from "./buyerformats.js";
import { syncBankStatements } from "./bankmail.js";

const ID = "mailpayments";
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const num = (s) => +String(s ?? "").replace(/[^\d.]/g, "") || 0;
const dmy = (s) => { const m = String(s || "").match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const dMonY = (s) => { const m = String(s || "").match(/(\d{1,2})\s+([A-Za-z]{3})\w*\s+(\d{4})/); return m && MONTHS[m[2].toLowerCase()] ? `${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null; };

export const SOURCES = [
  {
    key: "hyperpure", label: "Hyperpure payment emails", buyer: "ZOMATO HYPERPURE",
    query: 'from:noreply@hyperpure.com subject:"payment confirmation"',
    parse(m) {
      const out = [];
      const cells = (row) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => c[1].replace(/<[^>]+>/g, "").trim());
      for (const r of m.text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const c = cells(r[1]);
        if (c.length >= 7 && /-GRN-/i.test(c[2])) out.push({ grnId: c[2], invoice: c[3], paidOn: dMonY(c[4]), amount: num(c[5]), utr: c[6], paymentNo: "" });
      }
      if (!out.length) // the HTML was already flattened to text
        for (const r of m.text.matchAll(/(\S+-GRN-\S+)\s+(\S+)\s+(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})\s+([\d.,]+)\s+([A-Z0-9]+)/g))
          out.push({ grnId: r[1], invoice: r[2], paidOn: dMonY(r[3]), amount: num(r[4]), utr: r[5], paymentNo: "" });
      return out;
    },
  },
  {
    key: "jupiterkart", label: "Jupiter Kart payment emails", buyer: "JUPITER KART",
    query: 'from:message-service@sender.zoho-books.in "JUPITER KART"',
    parse(m) {
      const t = m.text.replace(/<[^>]+>/g, " ");
      const utr = t.match(/UTR Number\s*([A-Z0-9]{8,})/i)?.[1] || t.match(/([A-Z0-9]{10,})\s*UTR Number/)?.[1] || "";
      const paymentNo = t.match(/(\d+)\s*Payment#/)?.[1] || "";
      const paidOn = dmy(t.match(/Payment Initiated Date\s*(\d{2}\/\d{2}\/\d{4})/)?.[1]) || dmy(t.match(/(\d{2}\/\d{2}\/\d{4})\s*Payment Date/)?.[1]) || m.date;
      const out = [];
      for (const r of t.matchAll(/\b(ENP-\d+)\s+\d{2}\/\d{2}\/\d{4}\s+₹?\s*([\d,]+\.\d{2})\s+₹?\s*([\d,]+\.\d{2})/g))
        out.push({ invoice: r[1], amount: num(r[3]), paidOn, utr, paymentNo });
      return out;
    },
  },
  {
    key: "more", label: "More Retail payment advices", buyer: "MORE RETAIL", tieByAmount: true, adviceGrns: { prefix: "MORE-INV-", buyer: BUYERS.more, platform: "More Retail" },
    query: 'from:docs@more.in subject:"Payment Advice"',
    // Excel breakup: one line per invoice ("017/26-27_20261119620"); the hub's GRN has the vendor invoice no. ("017").
    parse(m) {
      return sheetRows(m.docText, ["Standard Invoice No.", "Paid & Adj Amt"]).filter((r) => r["Standard Invoice No."]).map((r) => ({
        invoice: r["Standard Invoice No."].split("/")[0], invoiceAmount: num(r["Invoice Amount"]), invoiceDate: (r["Standard Invoice No."].match(/_(\d{4})(\d{2})(\d{2})/) || []).slice(1).join("-") || null, amount: num(r["Paid & Adj Amt"]), paidOn: r["Accounting Date"]?.slice(0, 10) || m.date,
        utr: r["UTR / Adjustment Ref"] || "", paymentNo: r["Application No."] || "", full: num(r["Paid & Adj Amt"]) >= num(r["Invoice Amount"]) - 1,
      }));
    },
  },
  {
    // A ledger, not a receipt: it lists unpaid and part-paid GRNs too, so its Remarks decide.
    key: "ninjacart", label: "Ninjacart payment ledger", buyer: "NINJACART", ledger: true,
    query: 'from:nc_vendor_mailer@ninjacart.com',
    // Paid value is net of Ninjacart's processing charge and TDS, so "Fully Paid" in Remarks decides, not the amount.
    parse(m) {
      // "Payment Advice" mails: a receipt, so the GRN it names is paid.
      const adv = ninjacartAdviceRows(m.text);
      if (adv.length) return adv.map((r) => ({ grnId: r.grnId, invoice: "", amount: r.amount, paidOn: r.paidOn, utr: r.utr, paymentNo: `PO ${r.poId}`, full: true, advice: { poId: r.poId, poDate: r.poDate, facility: r.facility } }));
      return sheetRows(m.docText, ["GRNID", "Paid_Value", "Paid_Date"]).filter((r) => r.GRNID && num(r.Paid_Value)).map((r) => ({
        grnId: r.GRNID, invoice: "", amount: num(r.Paid_Value), paidOn: r.Paid_Date?.slice(0, 10) || null, utr: "", paymentNo: r.POID ? `PO ${r.POID}` : "",
        full: /fully paid/i.test(r.Remarks || ""),
      }));
    },
  },
  {
    key: "kpn", label: "KPN payment advices", buyer: "KPN FARM FRESH",
    query: 'from:vendor.support@kpnfarmfresh.com "Payment Advice"',
    parse(m) {
      const t = m.text;
      const paidOn = dDMonY(t.match(/Payment Date:\s*([\d]{2}-[A-Za-z]{3}-\d{4})/)?.[1]) || dmy(t.match(/(\d{2}\/\d{2}\/\d{4})\s*Payment Date/)?.[1]) || m.date;
      const utr = t.match(/UTR No\.?:\s*([A-Z0-9]+)/i)?.[1] || "";
      const paymentNo = (t.match(/(BP\s*\/\s*\d{4}\s*\/\s*\d+)\s*Payment#/)?.[1] || "").replace(/\s+/g, "");
      const seen = new Map();
      for (const r of t.matchAll(/\b(ENP-\d+)\s+\d{2}\/\d{2}\/\d{4}\s+₹?\s*([\d,]+\.\d{2})\s+₹?\s*([\d,]+\.\d{2})/g))
        seen.set(r[1], { grnId: `KPN-${r[1]}`, invoice: r[1], amount: num(r[3]), paidOn, utr, paymentNo, full: num(r[3]) >= num(r[2]) - 1 });
      return [...seen.values()];
    },
  },
];
const dDMonY = (s) => { const m = String(s || "").match(/(\d{2})-([A-Za-z]{3})-(\d{4})/); return m ? `${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, "0")}-${m[1]}` : null; };

// HDFC payment advices for Hyperpure (password-protected PDF, opened with HDFC_ADVICE_PASSWORD): one NEFT per batch,
// with only date, UTR and amount. The amount is the GRNs paid less 0.1% TDS (194Q), so GRNs are found by amount:
// first the unpaid GRNs due that day, else a set of unpaid GRNs due around that date adding up to amount / 0.999.
const HDFC_QUERY = 'from:corporatenetbanking.automailer@hdfcbank.bank.in "ZOMATO HYPERPURE"';
const TDS = 0.999;
function parseHdfc(m) {
  const t = m.docText || "";
  const d = t.match(/Date\s*:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  const amount = num(t.match(/Amount\s*:\s*([\d.,]+)/)?.[1]);
  return d && amount ? [{ date: `${d[3]}-${d[2]}-${d[1]}`, amount, utr: t.match(/UTR \/ RRN No\s*:\s*(\S+)/)?.[1] || "" }] : [];
}
const near = (sum, amt) => Math.abs(sum * TDS - amt) <= 1.5;
function pickSet(cands, amt) {
  const list = cands.slice(0, 22); let best = null;
  const dfs = (i, picked, sum) => {
    if (best) return;
    if (picked.length && near(sum, amt)) { best = picked.slice(); return; }
    if (picked.length >= 10 || i >= list.length || sum * TDS > amt + 2) return;
    picked.push(list[i]); dfs(i + 1, picked, sum + (+list[i].grnAmount || 0)); picked.pop();
    dfs(i + 1, picked, sum);
  };
  dfs(0, [], 0);
  return best;
}
// advices: [{date, amount, utr}] → payment lines for applyPortalPayments, one per GRN.
// GRNs earlier marked paid by these advices count as open again: every run re-matches from scratch, so a wrong pick is corrected.
// Pass 1: advices that pay exactly the GRNs due that day. Pass 2: the rest, searching unpaid GRNs due near the date
// (closest first). Pass 3: big batches, all GRNs due in a run of days ending near the advice date.
// ties: { <UTR>: [GRN ids] or "none" } chosen by hand on the matching screen; they are applied first and never changed.
// oldGrns: Hyperpure GRNs dated before DATA_FROM (deleted from the hub). Advices from late Sep / early Oct paid them,
// so they stay matchable here: those advices then don't take October GRNs. Lines for them are dropped (no GRN to mark).
export function matchHdfcAdvices(state, advices, portal, ties = {}, oldGrns = []) {
  const live = new Set(state.grns.map((g) => g.id));
  state = { ...state, grns: [...state.grns, ...oldGrns.filter((g) => !live.has(g.id)).map((g) => ({ ...g, old: true }))] };
  // GRNs already paid by another record (e.g. Hyperpure's own confirmation emails) stay matchable: an advice may be that same payment.
  // Only GRNs marked paid by hand are left out.
  // Advices matched by hand on the GRN page: their GRNs and UTRs are settled.
  const byHand = state.grns.filter((g) => g.portalPayment?.portal === "HDFC advice (matched by hand)");
  const handUtr = new Set(byHand.map((g) => g.portalPayment.utr));
  const taken = new Set([...state.grns.filter((g) => g.paid && g.paidManual), ...byHand].map((g) => g.id));
  advices = advices.filter((a) => !handUtr.has(a.utr));
  const hp = state.grns.filter((g) => /HYPERPURE/i.test(g.buyer || "") && g.paymentDate).sort((a, b) => a.paymentDate.localeCompare(b.paymentDate));
  const days = (a, b) => (new Date(a) - new Date(b)) / 864e5;
  const sumOf = (l) => l.reduce((x, g) => x + (+g.grnAmount || 0), 0);
  const out = [];
  const take = (a, set) => { for (const g of set) { taken.add(g.id); out.push({ grnId: g.id, invoice: "", amount: Math.round(g.grnAmount * TDS * 100) / 100, tds: Math.round(g.grnAmount * (1 - TDS) * 100) / 100, paidOn: a.date, utr: a.utr, paymentNo: "", full: true }); } };
  let left = [...new Map(advices.map((a) => [a.utr || `${a.date}|${a.amount}`, a])).values()].sort((a, b) => a.date.localeCompare(b.date));
  // Pass 0: matches chosen by hand
  const byId = new Map(hp.map((g) => [g.id, g]));
  left = left.filter((a) => { const t = ties[a.utr]; if (!t) return true; if (Array.isArray(t)) take(a, t.map((id) => byId.get(id)).filter(Boolean)); return false; });
  left = left.filter((a) => { const d = hp.filter((g) => !taken.has(g.id) && g.paymentDate === a.date); if (d.length && near(sumOf(d), a.amount)) { take(a, d); return false; } return true; });
  // Pass 1b: one GRN paying the whole advice (closest due date).
  left = left.filter((a) => { const g = hp.filter((g) => !taken.has(g.id) && Math.abs(days(g.paymentDate, a.date)) <= 10 && near(+g.grnAmount || 0, a.amount)).sort((x, y) => Math.abs(days(x.paymentDate, a.date)) - Math.abs(days(y.paymentDate, a.date)))[0]; if (g) { take(a, [g]); return false; } return true; });
  // Pass 1c: all GRNs due on one day within a few days of the advice.
  left = left.filter((a) => { for (const off of [1, -1, 2, -2, 3, -3]) { const day = new Date(new Date(a.date).getTime() + off * 864e5).toISOString().slice(0, 10); const d = hp.filter((g) => !taken.has(g.id) && g.paymentDate === day); if (d.length && near(sumOf(d), a.amount)) { take(a, d); return false; } } return true; });
  left = left.filter((a) => {
    const open = hp.filter((g) => !taken.has(g.id) && days(g.paymentDate, a.date) <= 7 && days(a.date, g.paymentDate) <= 45).sort((x, y) => Math.abs(days(x.paymentDate, a.date)) - Math.abs(days(y.paymentDate, a.date)));
    const set = pickSet(open, a.amount); if (set) { take(a, set); return false; } return true;
  });
  left = left.filter((a) => {
    const open = hp.filter((g) => !taken.has(g.id) && days(g.paymentDate, a.date) <= 7);
    for (let i = 0; i < open.length; i++) { let sum = 0; for (let j = i; j < open.length; j++) { sum += +open[j].grnAmount || 0; if (near(sum, a.amount)) { take(a, open.slice(i, j + 1)); return false; } if (sum * TDS > a.amount + 2) break; } }
    return true;
  });
  left = left.filter((a) => ties[a.utr] !== "none");
  const oldIds = new Set(oldGrns.map((g) => g.id));
  return { lines: out.filter((l) => !oldIds.has(l.grnId) || live.has(l.grnId)), oldLines: out.filter((l) => oldIds.has(l.grnId) && !live.has(l.grnId)), advices: advices.length, unmatched: left.length, unmatchedList: left };
}

// Advice invoice numbers sometimes differ slightly from the GRN's ("214 A" for "214"). Lines whose invoice names no
// GRN of this buyer are tied by amount to one unpaid GRN dated on/before the payment, whose invoice number starts the same.
// Paid invoices with no GRN in the hub become GRN records "MORE-INV-<invoice>" (amount = invoice amount, dated from the
// invoice number's date), and their payment lines are tied to them so they are marked paid.
async function addAdviceGrns(src, lines) {
  const key = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const state = await readState();
  const mine = state.grns.filter((g) => String(g.buyer || "").toUpperCase().includes(src.buyer) && !g.fromPaymentAdvice);
  const named = (inv) => mine.some((g) => key(g.invoice) && key(inv).startsWith(key(g.invoice)));
  const by = new Map();
  for (const p of lines) if (!p.grnId && p.invoice && !named(p.invoice)) { const k = key(p.invoice); if (!by.has(k)) by.set(k, []); by.get(k).push(p); }
  // Invoices fully paid before DATA_FROM are not created (they would only be removed again).
  for (const [k, list] of by) if (list.every((x) => String(x.paidOn) < DATA_FROM)) by.delete(k);
  const grns = [...by.values()].map((list) => {
    const p = list[0], paidDates = list.map((x) => String(x.paidOn)).sort();
    const amount = Math.max(...list.map((x) => +x.invoiceAmount || 0)) || list.reduce((a, x) => a + (+x.amount || 0), 0);
    const g = src.adviceGrns; // { prefix, buyer, platform }
    return { id: `${g.prefix}${p.invoice}`, poId: "", invoice: p.invoice, grnAmount: amount, invoiceAmount: amount, date: p.invoiceDate || paidDates[0], paid: false, items: [],
      buyer: g.buyer, buyerFrom: `${g.platform} payment advice`, buyerGstin: "", platform: g.platform, owner: "", fromPaymentAdvice: true };
  });
  await apply("addAdviceGrns", { grns });
  const ids = new Set((await readState()).grns.map((g) => g.id));
  const pre = src.adviceGrns.prefix;
  return lines.map((p) => (!p.grnId && by.has(key(p.invoice)) && ids.has(`${pre}${p.invoice}`) ? { ...p, grnId: `${pre}${p.invoice}`, invoice: "" } : p));
}

export function tieByAmount(state, buyer, payments) {
  const key = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const mine = state.grns.filter((g) => String(g.buyer || "").toUpperCase().includes(buyer));
  const known = new Set(mine.flatMap((g) => [key(g.invoice), key(g.id)]).filter(Boolean));
  const groups = new Map();
  for (const p of payments) { const k = key(p.grnId || p.invoice); if (known.has(k)) continue; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  const tied = new Map();
  for (const [k, list] of groups) {
    const sum = list.reduce((a, p) => a + (+p.amount || 0), 0), last = list.map((p) => String(p.paidOn)).sort().pop();
    const fits = mine.filter((g) => !g.paid && Math.abs((+g.grnAmount || 0) - sum) <= 1 && (g.date || "") <= last && key(g.invoice) && k.startsWith(key(g.invoice)));
    if (fits.length === 1) for (const p of list) tied.set(p, fits[0].id);
  }
  return payments.map((p) => (tied.has(p) ? { ...p, grnId: tied.get(p), adviceInvoice: p.invoice, invoice: "" } : p));
}

const running = (globalThis.__mailPayRunning ||= { on: false });

// all: re-read every message, not only new ones.
export async function syncMailPayments({ all = false } = {}) {
  if (running.on) return { skipped: "already running" };
  running.on = true;
  const startedAt = new Date().toISOString();
  const st = (await readIntegration(ID)) || {};
  const seen = all ? {} : { ...(st.seen || {}) };
  const results = {};
  let hdfcUnmatched = st.hdfcUnmatched || [];
  try {
    const inboxes = (await listAccounts()).map((a) => a.email);
    for (const src of SOURCES) {
      const payments = []; let emails = 0, errors = 0;
      for (const inbox of inboxes) {
        const ids = await searchMessageIds(inbox, src.query, 1000).catch(() => []);
        for (const id of ids) {
          if (seen[id]) { payments.push(...seen[id]); continue; }
          try { const m = await getMessage(inbox, id); const p = src.parse(m).map((x) => ({ ...x, full: src.ledger && !x.full ? false : true, mail: m.subject.slice(0, 80) })); seen[id] = p; payments.push(...p); emails++; }
          catch { errors++; }
        }
      }
      let lines = src.tieByAmount ? tieByAmount(await readState(), src.buyer, payments) : payments;
      if (src.adviceGrns) lines = await addAdviceGrns(src, lines);
      if (src.key === "ninjacart") { // GRNs paid after the last monthly ledger: create them from the advice rows
        const have = new Set((await readState()).grns.map((g) => g.id));
        const recs = new Map();
        for (const p of lines) if (p.advice && !have.has(p.grnId)) { const r = recs.get(p.grnId); if (r) { r.grnAmount += p.amount; r.invoiceAmount += p.amount; continue; }
          recs.set(p.grnId, { id: p.grnId, poId: p.advice.poId, invoice: "", grnAmount: p.amount, invoiceAmount: p.amount, date: p.advice.poDate, location: p.advice.facility, paid: false, items: [],
            buyer: BUYERS.ninjacart, buyerFrom: "Ninjacart payment advice", buyerGstin: "", platform: "Ninjacart", owner: "", fromPaymentAdvice: true }); }
        if (recs.size) await apply("addAdviceGrns", { grns: [...recs.values()] });
      }
      const { result } = await apply("applyPortalPayments", { portal: src.label, buyer: src.buyer, payments: lines });
      results[src.key] = { label: src.label, payments: payments.length, newEmails: emails, errors, ...result };
    }
    // HDFC advices for Hyperpure (needs HDFC_ADVICE_PASSWORD).
    if (process.env.HDFC_ADVICE_PASSWORD) {
      const advices = []; let emails = 0, errors = 0;
      for (const inbox of inboxes) {
        for (const id of await searchMessageIds(inbox, HDFC_QUERY, 1000).catch(() => [])) {
          const k = `hdfc:${id}`;
          if (seen[k]) { advices.push(...seen[k]); continue; }
          try { const p = parseHdfc(await getMessage(inbox, id)); seen[k] = p; advices.push(...p); emails++; } catch { errors++; }
        }
      }
      const portal = "HDFC payment advice (Hyperpure)";
      const { lines, unmatched, unmatchedList } = matchHdfcAdvices(await readState(), advices, portal, st.hdfcTies || {}, st.oldHpGrns || []);
      const { result } = await apply("applyPortalPayments", { portal, buyer: "ZOMATO HYPERPURE", payments: lines, replace: true });
      hdfcUnmatched = unmatchedList;
      results.hdfc = { label: "HDFC advices (Hyperpure)", payments: advices.length, newEmails: emails, errors, unmatchedAdvices: unmatched, ...result };
    }
    // Bank statements that arrive by email (Axis ...8823, etc.): record credits and auto-apply the exact ones.
    try {
      const b = await syncBankStatements();
      results.bank = { label: "Bank statements", payments: b.credits || 0, marked: b.marked || 0, autoApplied: b.autoApplied || 0, pending: b.pending || 0 };
    } catch (e) { results.bank = { label: "Bank statements", payments: 0, marked: 0, error: e.message }; }
    // POs/GRNs dated before DATA_FROM go once payments are matched; GRNs paid on/after it stay with their payment.
    results.pruned = { label: "Removed (before " + DATA_FROM + ")", payments: 0, marked: 0, ...(await apply("pruneOld", { from: DATA_FROM })).result };
    await writeIntegration(ID, { ...(await readIntegration(ID)), seen, lastSync: startedAt, lastResult: results, hdfcUnmatched, lastError: "" });
    console.log(`[mailpay] ${Object.values(results).map((r) => `${r.label}: ${r.payments} payments, ${r.marked} marked paid`).join(" · ")}`);
    return results;
  } catch (e) {
    await writeIntegration(ID, { ...st, lastError: e.message, lastErrorAt: new Date().toISOString() }).catch(() => {});
    throw e;
  } finally { running.on = false; }
}

// Matching screen for Hyperpure's HDFC advices: every advice with the GRNs it is matched to.
const HDFC_PORTAL = "HDFC payment advice (Hyperpure)";
const savedAdvices = (st) => [...new Map(Object.entries(st.seen || {}).filter(([k]) => k.startsWith("hdfc:")).flatMap(([, v]) => v).map((a) => [a.utr || `${a.date}|${a.amount}`, a])).values()];
export async function hdfcMatches() {
  const st = (await readIntegration(ID)) || {};
  const ties = st.hdfcTies || {};
  const { lines, oldLines } = matchHdfcAdvices(await readState(), savedAdvices(st), HDFC_PORTAL, ties, st.oldHpGrns || []);
  const by = {}; for (const l of lines) (by[l.utr] ||= []).push(l.grnId);
  const old = {}, oldAmt = {}; for (const l of oldLines) { old[l.utr] = (old[l.utr] || 0) + 1; oldAmt[l.utr] = (oldAmt[l.utr] || 0) + l.amount; }
  return { lastSync: st.lastSync || null, advices: savedAdvices(st).sort((a, b) => b.date.localeCompare(a.date)).map((a) => ({ ...a, grnIds: by[a.utr] || [], oldGrns: old[a.utr] || 0, oldAmount: Math.round((oldAmt[a.utr] || 0) * 100) / 100, manual: !!ties[a.utr], none: ties[a.utr] === "none" })) };
}
// changes: { <UTR>: [GRN ids] | "none" | null (back to automatic) }. Saved, then all advices are re-matched and applied now.
export async function setHdfcTies(changes = {}) {
  const st = (await readIntegration(ID)) || {};
  const ties = { ...(st.hdfcTies || {}) };
  for (const [utr, v] of Object.entries(changes)) { if (v === null || v === "" || (Array.isArray(v) && !v.length)) delete ties[utr]; else ties[utr] = v; }
  const { lines, unmatchedList } = matchHdfcAdvices(await readState(), savedAdvices(st), HDFC_PORTAL, ties, st.oldHpGrns || []);
  const { result } = await apply("applyPortalPayments", { portal: HDFC_PORTAL, buyer: "ZOMATO HYPERPURE", payments: lines, replace: true });
  await writeIntegration(ID, { ...(await readIntegration(ID)), hdfcTies: ties, hdfcUnmatched: unmatchedList });
  return result;
}

export async function mailPayStatus() {
  const s = (await readIntegration(ID)) || {};
  return { lastSync: s.lastSync || null, lastResult: s.lastResult || null, lastError: s.lastError || "", emailsRead: Object.keys(s.seen || {}).length, hdfcUnmatched: s.hdfcUnmatched || [], intervalHours: 2, sources: SOURCES.map((x) => ({ key: x.key, label: x.label })) };
}

export function startMailPayScheduler() {
  if (globalThis.__mailPayTimer) return;
  globalThis.__mailPayTimer = setInterval(() => syncMailPayments().catch(() => {}), 2 * 3600e3);
  setTimeout(() => syncMailPayments().catch(() => {}), 90_000);
  console.log("[mailpay] reading payment emails every 2 h");
}
