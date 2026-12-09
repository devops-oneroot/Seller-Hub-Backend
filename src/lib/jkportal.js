// Jupiter Kart vendor portal (vendors.zohocreatorportal.in, a Zoho Creator portal with Zoho Analytics reports).
// Signs in with SWIGGY_PORTAL_EMAIL / SWIGGY_PORTAL_PASSWORD in a hidden browser, opens the
// "Payment Adjustment Invoice Level Report" and reads which invoice was paid, when, how much and with which UTR.
// Read-only: it never changes anything on the portal.
import { readIntegration, writeIntegration } from "./storage.js";
import { apply, DATA_FROM, readState } from "./db.js";

const PORTAL = "https://vendors.zohocreatorportal.in/";
const REPORT = `${PORTAL}#Payment_Adjustment_Invoice_Level_Report`;
const ID = "jupiterkart";
export const jkEmail = () => String(process.env.SWIGGY_PORTAL_EMAIL || "").trim();
const configured = () => !!(jkEmail() && process.env.SWIGGY_PORTAL_PASSWORD);
export const jkIntervalHours = () => Math.max(1, +process.env.JK_SYNC_HOURS || 6);
// The portal scrape runs Chromium, which needs more memory than a small (512 MB) host has — launching
// it there OOM-kills the whole process. Set JK_PORTAL_SYNC=off on such hosts to disable auto + manual
// portal sync (run it from a machine with enough RAM instead). Unset/anything else = enabled.
const syncEnabled = () => !/^(0|off|false|no)$/i.test(String(process.env.JK_PORTAL_SYNC ?? "").trim());

const v = (c) => (Array.isArray(c) ? c[c.length - 1] : c);
const num = (s) => +String(s ?? "").replace(/[^\d.-]/g, "") || 0;
const isoDate = (s) => { const m = String(s || "").match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };

// The portal is sometimes slow to answer: try each page up to 3 times, waiting longer each time.
async function open(page, url) {
  for (let i = 1; ; i++) {
    try { return await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 * i }); }
    catch (e) {
      if (i >= 3 || !/Timeout|net::ERR/i.test(e.message)) throw e;
      console.log(`[jupiterkart] ${url} did not load (try ${i}), retrying`);
      await page.waitForTimeout(10_000 * i);
    }
  }
}
// Short readable error for the Gmail page (Playwright adds colour codes and a call log).
const plainError = (e) => {
  const m = String(e?.message || e).replace(/\u001b\[[0-9;]*m/g, "").split("Call log")[0].trim();
  return /Timeout .*exceeded/i.test(m) ? "The Jupiter Kart portal did not respond (tried 3 times). It is probably slow or down; the next check will try again." : m.slice(0, 300);
};

async function browser() {
  const { chromium } = await import("playwright");
  // Option C: run Chromium on a remote browser service (e.g. Browserless) so a small host (512 MB
  // Render) never has to launch it and OOM. Set JK_BROWSER_WS to the service's Playwright WebSocket
  // endpoint (wss://...). Unset -> launch Chromium locally (dev, or a host with enough RAM).
  const ws = String(process.env.JK_BROWSER_WS || "").trim();
  if (ws) {
    // A Playwright-server endpoint (contains "playwright") uses connect(); a plain CDP endpoint uses
    // connectOverCDP(), which is version-tolerant and the safest default with services like Browserless.
    return /playwright/i.test(ws)
      ? chromium.connect(ws, { timeout: 120_000 })
      : chromium.connectOverCDP(ws, { timeout: 120_000 });
  }
  // Flags for a constrained container: the sandbox needs privileges we don't have, /dev/shm is tiny
  // so Chromium must use /tmp, and there's no GPU. Without these Chromium often crashes on launch.
  return chromium.launch({
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote", "--single-process"],
  });
}

// Fills the Zoho sign-in form (it lives inside an iframe).
async function signIn(page) {
  const find = async (sel, tries = 30) => {
    for (let t = 0; t < tries; t++) {
      for (const f of page.frames()) { const l = f.locator(sel).first(); if ((await l.count().catch(() => 0)) && (await l.isVisible().catch(() => false))) return l; }
      await page.waitForTimeout(1000);
    }
    return null;
  };
  const emailBox = await find('input[placeholder="Email Address"], input[name="LOGIN_ID"], input#login_id', 10);
  if (!emailBox) return false; // already signed in
  await emailBox.fill(jkEmail());
  await (await find('button:has-text("Next"), #nextbtn')).click();
  const pw = await find('input[type="password"]');
  if (!pw) throw new Error("The portal did not ask for a password (it may want a code or a CAPTCHA). Sign in once by hand.");
  await pw.fill(process.env.SWIGGY_PORTAL_PASSWORD);
  await (await find('button:has-text("Sign In"), button:has-text("Sign in"), #nextbtn')).click();
  await page.waitForTimeout(8000);
  const err = await find('.fielderror, .errorlabel, [class*="error"]:visible', 2);
  if (err && (await err.innerText().catch(() => "")).trim()) throw new Error(`Portal sign-in failed: ${(await err.innerText()).trim().slice(0, 120)}`);
  return true;
}

// Opens the report and collects every row the embedded Zoho Analytics table loads.
export async function readPayments() {
  const st = (await readIntegration(ID)) || {};
  const b = await browser();
  try {
    const ctx = await b.newContext({ viewport: { width: 1500, height: 1000 }, ...(st.storage ? { storageState: st.storage } : {}) });
    const page = await ctx.newPage();
    let order = null, total = null; const rows = new Map(); const names = {};
    page.on("response", async (r) => {
      const u = r.url();
      if (!/AnalysisViewJSON|ZDBReportAction\.ma/.test(u)) return;
      try {
        const j = JSON.parse(await r.text());
        if (/AnalysisViewJSON/.test(u)) for (const c of j.data?.viewConfigJSON?.ZAViewColInst || []) names[c.COLUMN_ID] = c.DISPLAY_NAME;
        else if (j.dataText && /invoice/i.test(j.new_grid?.[1] || "")) { order = j.grid_param?.dataColOrder || order; total = j.navigInfo?.[2] ?? total; for (const row of j.dataText) rows.set(row[row.length - 1], row); }
      } catch { /* not a data call */ }
    });
    await open(page, PORTAL);
    await page.waitForTimeout(6000);
    let loggedIn = false;
    if (await signIn(page)) loggedIn = true;
    await open(page, REPORT);
    for (let t = 0; t < 60 && !(order && total != null && rows.size >= total); t++) await page.waitForTimeout(1500);
    if (!order) throw new Error("The payment report did not load (the portal layout may have changed).");
    // Large reports load in pages: scroll the table until every row has arrived.
    for (let t = 0; t < 40 && rows.size < total; t++) {
      for (const f of page.frames().filter((f) => /analytics\.zoho/.test(f.url()))) await f.evaluate(() => document.querySelectorAll("div").forEach((d) => { if (d.scrollHeight > d.clientHeight + 50) d.scrollTop = d.scrollHeight; })).catch(() => {});
      await page.waitForTimeout(2000);
    }
    const col = (name) => order.findIndex((id) => (names[id] || "").toLowerCase() === name.toLowerCase());
    const I = { inv: col("Invoice Number"), amt: col("Adjusted with invoice"), no: col("Payment Number"), date: col("Payment Date"), utr: col("Payment Reference No"), org: col("Organization Name") };
    if (I.inv < 0 || I.amt < 0) throw new Error("The payment report columns changed: Invoice Number / Adjusted with invoice not found.");
    const payments = [...rows.values()].map((r) => ({ invoice: String(v(r[I.inv]) || "").trim(), amount: num(v(r[I.amt])), paymentNo: String(v(r[I.no]) || ""), paidOn: isoDate(v(r[I.date])), utr: String(v(r[I.utr]) || ""), org: String(v(r[I.org]) || "") }));
    await writeIntegration(ID, { ...st, storage: await ctx.storageState(), ...(loggedIn ? { lastLogin: new Date().toISOString() } : {}) });
    return { payments, total, complete: rows.size >= (total || 0) };
  } finally { await b.close(); }
}

// Ties each portal payment line to one GRN. Many GRNs carry a wrong invoice number ("1", "123", "ENP--1504"),
// so the invoice number is trusted only when its amount fits; otherwise the line is matched by amount to an
// unpaid Jupiter Kart GRN received before the payment (exact first, then within 1% for deductions).
// ties: { <portal invoice no., letters+digits>: GRN id, or "none" to leave it unmatched } chosen by hand; they come first.
export function assignJkGrns(state, payments, ties = {}) {
  const key = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const jk = state.grns.filter((g) => /JUPITER KART/i.test(g.buyer || ""));
  const byInv = new Map();
  for (const p of payments) { const k = key(p.invoice); if (!byInv.has(k)) byInv.set(k, { lines: [], sum: 0, last: "" }); const e = byInv.get(k); e.lines.push(p); e.sum += +p.amount || 0; if (String(p.paidOn) > e.last) e.last = String(p.paidOn); }
  const used = new Set(), out = [], left = [];
  const close = (a, b, tol) => Math.abs(a - b) <= Math.max(1, b * tol);
  const give = (e, g) => { used.add(g.id); for (const p of e.lines) out.push({ ...p, grnId: g.id, portalInvoice: p.invoice, invoice: "" }); };
  // 0. matches chosen by hand
  for (const [k, e] of [...byInv]) {
    const t = ties[k];
    if (!t) continue;
    byInv.delete(k);
    const g = t !== "none" && jk.find((x) => x.id === t);
    if (g) give(e, g); else for (const p of e.lines) out.push({ ...p, portalInvoice: p.invoice, invoice: "", manualNone: true });
  }
  // 1. invoice number (or GRN id) that names exactly one GRN whose amount fits
  for (const [k, e] of byInv) {
    const named = jk.filter((g) => !used.has(g.id) && (key(g.invoice) === k || key(g.id) === k));
    const g = named.find((g) => close(+g.grnAmount, e.sum, 0)) || (named.length === 1 && close(+named[0].grnAmount, e.sum, 0.5) ? named[0] : null);
    g ? give(e, g) : left.push(e);
  }
  // 2. by amount: exact, then within 1%, among GRNs not already tied, dated on/before the payment, closest date first
  for (const tol of [0, 0.01]) for (const e of left.splice(0)) {
    const g = jk.filter((g) => !used.has(g.id) && (g.date || "") <= e.last && close(+g.grnAmount, e.sum, tol)).sort((a, b) => (b.date || "").localeCompare(a.date || ""))[0];
    g ? give(e, g) : left.push(e);
  }
  for (const e of left) out.push(...e.lines); // still unmatched: left as the portal gave them
  return out;
}

// Payment lines from the last portal check with the GRN each is matched to (for the matching screen).
export async function jkMatches() {
  const st = (await readIntegration(ID)) || {};
  const ties = st.ties || {};
  const key = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const lines = assignJkGrns(await readState(), st.lastPayments || [], ties);
  return { lastSync: st.lastSync || null, lines: lines.map((p) => ({ invoice: p.portalInvoice || p.invoice, amount: p.amount, paidOn: p.paidOn, utr: p.utr, paymentNo: p.paymentNo, grnId: p.grnId || "", manual: !!ties[key(p.portalInvoice || p.invoice)] })) };
}

// Save matches chosen by hand ({ invoice: grnId | "none" | "" to go back to automatic }) and re-apply the last portal payments now.
export async function setJkTies(changes = {}) {
  const key = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const st = (await readIntegration(ID)) || {};
  const ties = { ...(st.ties || {}) };
  for (const [inv, grnId] of Object.entries(changes)) { if (grnId) ties[key(inv)] = grnId; else delete ties[key(inv)]; }
  await writeIntegration(ID, { ...st, ties });
  const tied = assignJkGrns(await readState(), st.lastPayments || [], ties);
  const { result } = await apply("applyPortalPayments", { portal: "Jupiter Kart portal", buyer: "JUPITER KART", payments: tied, replace: true });
  return result;
}

const running = (globalThis.__jkRunning ||= { on: false });
export async function syncJupiterKart() {
  if (!configured()) return { skipped: "SWIGGY_PORTAL_EMAIL / SWIGGY_PORTAL_PASSWORD not set" };
  if (running.on) return { skipped: "already running" };
  running.on = true;
  const startedAt = new Date().toISOString();
  try {
    const { payments, total, complete } = await readPayments();
    const tied = assignJkGrns(await readState(), payments, (await readIntegration(ID))?.ties || {});
    const { result } = await apply("applyPortalPayments", { portal: "Jupiter Kart portal", buyer: "JUPITER KART", payments: tied, replace: complete });
    await apply("pruneOld", { from: DATA_FROM });
    const summary = { payments: payments.length, total, complete, ...result };
    await writeIntegration(ID, { ...(await readIntegration(ID)), lastSync: startedAt, lastResult: summary, lastPayments: payments, lastError: "", connected: true }); // lastPayments: shown row by row on the Gmail page
    console.log(`[jupiterkart] ${payments.length} invoice payments read · ${result.marked} GRNs marked paid`);
    return summary;
  } catch (e) {
    console.error(`[jupiterkart] ${e.message}`);
    await writeIntegration(ID, { ...(await readIntegration(ID)), lastError: plainError(e), lastErrorAt: new Date().toISOString(), connected: false }).catch(() => {});
    throw e;
  } finally { running.on = false; }
}

// The portal scrape can run for minutes — far longer than a proxy/gateway (e.g. Vercel) will hold a
// request open. So kick it off in the background and return at once; the page polls jkStatus() (which
// reports `running`) and shows the result when it finishes.
export function startJupiterKart() {
  if (!configured()) return { started: false, skipped: "SWIGGY_PORTAL_EMAIL / SWIGGY_PORTAL_PASSWORD not set" };
  if (!syncEnabled()) return { started: false, skipped: "Portal sync is turned off on this server (JK_PORTAL_SYNC=off) because Chromium needs more memory than it has. Run it from a machine with more RAM." };
  if (running.on) return { started: false, running: true, skipped: "already running" };
  syncJupiterKart().catch(() => {}); // errors are recorded on the integration and shown on the page
  return { started: true, running: true };
}

export async function jkStatus() {
  const s = (await readIntegration(ID)) || {};
  return { configured: configured(), enabled: syncEnabled(), running: running.on, email: jkEmail(), connected: !!s.connected && !!s.storage, lastLogin: s.lastLogin || null, lastSync: s.lastSync || null, lastError: s.lastError || "", lastErrorAt: s.lastErrorAt || null, lastResult: s.lastResult || null, payments: s.lastPayments || [], intervalHours: jkIntervalHours() };
}

export function startJupiterKartScheduler() {
  if (globalThis.__jkTimer || !configured()) return;
  if (!syncEnabled()) { console.log("[jupiterkart] portal sync is OFF (JK_PORTAL_SYNC=off) — not launching Chromium on this host"); return; }
  globalThis.__jkTimer = setInterval(() => syncJupiterKart().catch(() => {}), jkIntervalHours() * 3600e3);
  setTimeout(() => syncJupiterKart().catch(() => {}), 60_000);
  console.log(`[jupiterkart] reading portal payments every ${jkIntervalHours()} h`);
}
