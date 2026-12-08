// Bank statement upload: reads the credits from an Excel / CSV / HTML-.xls statement and proposes which
// unpaid GRNs each credit pays. Nothing is marked paid here: the user ticks the matches, then /apply saves them.
import { normBuyer } from "./reducer.js";

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const num = (s) => { const t = String(s ?? "").replace(/,/g, "").trim(); const m = t.match(/-?\d+(?:\.\d+)?/); return m ? Math.abs(+m[0]) : 0; };
export function toISO(s) {
  const t = String(s ?? "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[/.\- ]([A-Za-z]{3})[A-Za-z]*[/.\- ](\d{2,4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})/);
  if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

// File → rows of cell strings.
async function readRows(buf, name) {
  const head = buf.subarray(0, 600).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<")) { // many banks' ".xls" is really an HTML table
    const html = buf.toString("utf8");
    return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim()));
  }
  if (/\.xlsx$/i.test(name) || buf.subarray(0, 2).toString() === "PK") {
    const { default: ExcelJS } = await import("exceljs");
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
    const cell = (v) => (v && typeof v === "object" ? (v instanceof Date ? v.toISOString().slice(0, 10) : v.result ?? v.text ?? v.richText?.map((r) => r.text).join("") ?? "") : v ?? "");
    const rows = []; wb.eachSheet((ws) => ws.eachRow((row) => rows.push(row.values.slice(1).map((v) => String(cell(v)).trim()))));
    return rows;
  }
  if (/\.xls$/i.test(name)) throw new Error("This is an old binary .xls file. Open it in Excel and save it as .xlsx or CSV, then upload again.");
  // CSV (quoted fields allowed)
  return buf.toString("utf8").split(/\r?\n/).map((line) => { const out = []; let cur = "", q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === "," && !q) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; });
}

const MONEY = /(?<![\d.])(\d{1,3}(?:,\d{2,3})+\.\d{2}|\d+\.\d{2})(?![\d])(\s*(?:Cr|CR|Dr|DR)\b)?/g;
const DATE_AT_START = /^\s*(\d{1,2}[/.\-][A-Za-z]{3}[A-Za-z]*[/.\-]\d{2,4}|\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2} [A-Za-z]{3} \d{2,4})/;
const UTR = /\b([A-Z]{4}[A-Z0-9]?\d{8,}|[A-Z]{4}H\d{10,}|\d{12})\b/;

// PDF page → text lines, rebuilt from the position of each piece of text (same row = same y).
async function pdfLines(buf, password) {
  const { getDocumentProxy } = await import("unpdf");
  let pdf;
  try { pdf = await getDocumentProxy(new Uint8Array(buf), password ? { password } : {}); }
  catch (e) {
    if (/password/i.test(e?.name + e?.message)) throw new Error(password ? "Wrong PDF password." : "This PDF is password-protected. Enter its password and upload again.");
    throw e;
  }
  const lines = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const { items } = await (await pdf.getPage(p)).getTextContent();
    const rows = [];
    for (const it of items) {
      if (!it.str?.trim()) continue;
      const y = it.transform[5], x = it.transform[4];
      let row = rows.find((r) => Math.abs(r.y - y) < 3);
      if (!row) rows.push((row = { y, parts: [] }));
      row.parts.push({ x, s: it.str.trim() });
    }
    rows.sort((a, b) => b.y - a.y).forEach((r) => lines.push({ page: p, y: r.y, text: r.parts.sort((a, b) => a.x - b.x).map((q) => q.s).join("  ") }));
  }
  return lines;
}

// Statements with an explicit Debit/Credit column (e.g. Axis Neo "Account Statement Report") print each transaction
// as "...particulars...  <amount>  CR|DR  <balance>  branch", with the S.No/date on a different physical line and the
// particulars wrapped across lines. We can't anchor on the date, so we anchor on that amount/CR-DR/balance triple and
// carry the most recent date down to each one. Only credits (CR) are returned.
const DRCR_ROW = /([\d,]+\.\d{2})\s+(CR|DR)\s+(-?[\d,]+\.\d{2})/i;
function readDrCrPdf(lines) {
  const rows = lines.map((l) => l.text);
  if (rows.filter((t) => DRCR_ROW.test(t)).length < 2) return null; // not this format
  const DATE = /\b(\d{2}[/.\-]\d{2}[/.\-]\d{4})\b/;
  let curDate = null;
  const credits = [];
  rows.forEach((text, i) => {
    const d = text.match(DATE); if (d && toISO(d[1])) curDate = toISO(d[1]);
    const m = text.match(DRCR_ROW);
    if (!m) return;
    if (m[2].toUpperCase() !== "CR") return; // a debit (money paid out)
    const amount = num(m[1]);
    if (!amount) return;
    // Narration: this line's text before the amount, plus any wrapped particulars on the lines just above
    // (lines with no amount/CR-DR triple and no "branch" tail), so the buyer name and UTR are captured.
    // The particulars column wraps onto the lines *after* the amount line (the beneficiary name / bank continue
    // below), up to the next amount line or the next numbered S.No+date row.
    let narr = text.slice(0, m.index);
    for (let k = i + 1; k <= i + 3 && k < rows.length; k++) { if (DRCR_ROW.test(rows[k]) || /^\s*\d+\s+\d{2}[/.\-]/.test(rows[k])) break; narr += " " + rows[k]; }
    const narration = narr.replace(/^\s*\d+\s+/, "").replace(DATE, " ").replace(/\b\d{2}[/.\-]\d{2}[/.\-]\d{4}\b/g, " ").replace(/\s+/g, " ").trim();
    credits.push({ date: curDate || "", narration, amount, ref: (narration.match(UTR) || [])[1] || "" });
  });
  return credits.filter((c) => c.date);
}

// Transactions start with a date; lines without one continue the narration above.
// Each row's last amount is the balance and the one before it the transaction amount; it is a credit when the balance went up.
async function readPdfCredits(buf, password) {
  const lines = await pdfLines(buf, password);
  const drcr = readDrCrPdf(lines);
  if (drcr && drcr.length) return { credits: drcr, columns: ["PDF statement (Debit/Credit column)"], pdfRows: drcr.length };
  const all = lines.map((l) => l.text).join("\n");
  let prev = num(all.match(/Opening\s*Balance[^\d\n]{0,40}([\d,]+\.\d{2})/i)?.[1]) || null;
  // Rows that start with a date are transactions. A wrapped narration line (no date, no amount) belongs to the
  // nearer transaction row on the same page: below it when cells are top-aligned, above it when centred.
  const txns = [];
  lines.forEach((l, i) => { const m = l.text.match(DATE_AT_START); if (m && toISO(m[1])) txns.push({ date: toISO(m[1]), text: l.text.slice(m[0].length), at: i, page: l.page, y: l.y, before: [], after: [] }); });
  const hasMoney = (s) => [...s.matchAll(MONEY)].length > 0;
  lines.forEach((l, i) => {
    if (txns.some((t) => t.at === i) || hasMoney(l.text) || /^(page|statement|opening|closing|total|date\b)/i.test(l.text.trim())) return;
    const prev = [...txns].reverse().find((t) => t.at < i && t.page === l.page), next = txns.find((t) => t.at > i && t.page === l.page);
    const dp = prev ? Math.abs(prev.y - l.y) : Infinity, dn = next ? Math.abs(next.y - l.y) : Infinity;
    if (dp === Infinity && dn === Infinity) return;
    (dn < dp ? next.before : prev.after).push(l.text);
  });
  for (const t of txns) t.text = [...t.before, t.text, ...t.after].join(" ");
  const credits = []; let decided = 0;
  for (const t of txns) {
    const money = [...t.text.matchAll(MONEY)];
    if (money.length < 2) continue;
    const bal = num(money[money.length - 1][1]), amt = num(money[money.length - 2][1]);
    const mark = (money[money.length - 2][2] || "").trim().toUpperCase();
    // A standalone CR/DR token (its own column) is authoritative and works even on cash-credit / overdraft
    // accounts where the running balance is negative. Whitespace-delimited, so a narration like "ACH/DR/HDFC" is ignored.
    const tokens = [...t.text.matchAll(/(?:^|\s)(CR|DR)(?=\s|$)/gi)].map((m) => m[1].toUpperCase());
    let isCredit = null;
    if (tokens.length) isCredit = tokens[tokens.length - 1] === "CR";
    else if (mark) isCredit = mark === "CR";
    else if (prev != null && Math.abs(prev + amt - bal) < 0.02) isCredit = true;
    else if (prev != null && Math.abs(prev - amt - bal) < 0.02) isCredit = false;
    prev = bal;
    if (isCredit == null) continue;
    decided++;
    if (!isCredit || !amt) continue;
    const narration = t.text.replace(MONEY, " ").replace(/\b\d{1,2}[/.\-](?:\d{1,2}|[A-Za-z]{3})[/.\-]\d{2,4}\b/g, " ").replace(/\s+/g, " ").trim();
    credits.push({ date: t.date, narration, amount: amt, ref: (narration.match(UTR) || [])[1] || "" });
  }
  if (!txns.length) throw new Error("No transactions found in this PDF. If it is a scanned image, download the statement from net banking instead.");
  if (!decided) throw new Error("Could not tell credits from debits in this PDF (no running balance column). Download it as Excel or CSV instead.");
  return { credits, columns: ["PDF statement"], pdfRows: txns.length };
}

// Finds the header row and returns the credits: { date, narration, amount, ref }.
export async function readCredits(buf, name, password) {
  if (buf.subarray(0, 5).toString() === "%PDF-") return readPdfCredits(buf, password);
  const rows = await readRows(buf, name);
  const find = (h, rx, not) => h.findIndex((c) => rx.test(c) && !(not && not.test(c)));
  for (let i = 0; i < Math.min(rows.length, 60); i++) {
    const h = rows[i].map((c) => String(c).toLowerCase());
    const date = find(h, /date/, /value/) >= 0 ? find(h, /date/, /value/) : find(h, /date/);
    const narr = find(h, /narration|description|particulars|remarks|details/) >= 0
      ? find(h, /narration|description|particulars|remarks|details/) : find(h, /transaction/, /date/);
    const credit = find(h, /credit|deposit|\bcr\b/, /debit|dr\/cr|cr\/dr/);
    const amount = find(h, /^amount|amount \(inr\)|txn amount/);
    const drcr = find(h, /dr\s*\/\s*cr|cr\s*\/\s*dr|debit\s*\/\s*credit|credit\s*\/\s*debit|dr\/cr|^type$/);
    const ref = find(h, /ref|chq|cheque|utr/);
    if (date < 0 || narr < 0 || (credit < 0 && !(amount >= 0 && drcr >= 0))) continue;
    const credits = [];
    for (const r of rows.slice(i + 1)) {
      const d = toISO(r[date]);
      if (!d) continue;
      const amt = credit >= 0 ? num(r[credit]) : /^c/i.test(String(r[drcr] || "").trim()) ? num(r[amount]) : 0;
      if (!amt) continue;
      const narration = String(r[narr] || "");
      const utr = (narration.match(/\b([A-Z]{4}[A-Z0-9]?\d{8,}|[A-Z]{4}H\d{10,}|\d{12})\b/) || [])[1] || "";
      credits.push({ date: d, narration, amount: amt, ref: (ref >= 0 && String(r[ref] || "").replace(/^0+$/, "")) || utr });
    }
    return { credits, columns: rows[i] };
  }
  throw new Error("Could not find the statement's header row (needs Date, Narration/Description and Credit/Deposit columns).");
}

// Words in a narration that identify each buyer.
const GENERIC = new Set(["PRIVATE", "LIMITED", "PVT", "LTD", "THE", "AND", "INDIA", "TECHNOLOGY", "TECHNOLOGIES", "ENTERPRISES", "RETAIL", "FARM", "FRESH", "SERVICES", "SOLUTIONS", "COMMERCE"]);
const EXTRA = { HYPERPURE: ["ZOMATO", "HYPERPURE"], JUPITER: ["JUPITER", "SWIGGY"], NINJACART: ["NINJACART", "63IDEAS"], MOKSH: ["MOKSH"], FIRSTCLUB: ["FIRSTCLUB", "FIRST CLUB"], KPN: ["KPN"], MORE: ["MORE RETAIL", "MORERETAIL"] };
function buyerKeys(buyers) {
  return buyers.map((b) => {
    const n = normBuyer(b);
    const words = n.split(/\s+/).filter((w) => w.length >= 3 && !GENERIC.has(w));
    const extra = Object.entries(EXTRA).filter(([k]) => n.includes(k)).flatMap(([, v]) => v);
    return { buyer: b, keys: [...new Set([...extra, ...(extra.length ? [] : words.slice(0, 2))])].map((k) => k.replace(/\s+/g, "")) };
  });
}

// Picks unpaid GRNs whose amounts add up to the credit (±₹1): one GRN, a run of consecutive ones, or up to 5 of the oldest 18.
function pickGrns(list, amount) {
  const amt = (g) => [g.grnAmount, g.netPayable].filter((x) => +x > 0);
  const near = (x) => Math.abs(x - amount) <= 1;
  for (const g of list) if (amt(g).some(near)) return [g];
  for (let i = 0; i < list.length; i++) { let s = 0; for (let j = i; j < list.length; j++) { s += +list[j].grnAmount || 0; if (near(s)) return list.slice(i, j + 1); if (s > amount + 1) break; } }
  const c = list.slice(0, 18); let best = null;
  const dfs = (start, picked, sum) => {
    if (best) return; if (near(sum) && picked.length) { best = picked.slice(); return; }
    if (picked.length >= 5 || sum > amount + 1) return;
    for (let k = start; k < c.length && !best; k++) { picked.push(c[k]); dfs(k + 1, picked, sum + (+c[k].grnAmount || 0)); picked.pop(); }
  };
  dfs(0, [], 0);
  return best;
}

export function proposeMatches(state, credits) {
  const keys = buyerKeys([...new Set(state.grns.map((g) => g.buyer).filter(Boolean))]);
  const usedRefs = new Set(state.grns.flatMap((g) => String(g.paymentRef || "").split(/,\s*/)).filter(Boolean));
  const taken = new Set();
  return credits.map((c, i) => {
    const narr = c.narration.toUpperCase().replace(/\s+/g, "");
    const who = keys.find((k) => k.keys.some((w) => narr.includes(w)));
    const base = { i, ...c, buyer: who?.buyer || "" };
    if (c.ref && usedRefs.has(c.ref)) return { ...base, status: "already", note: "This reference is already recorded on a GRN" };
    if (!who) return { ...base, status: "nobuyer", note: "No buyer name found in the narration" };
    const open = state.grns.filter((g) => g.buyer === who.buyer && !g.paid && !taken.has(g.id) && (!g.date || g.date <= c.date)).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    if (!open.length) return { ...base, status: "nogrn", note: "No unpaid GRNs for this buyer before this date" };
    const hit = pickGrns(open, c.amount);
    if (!hit) return { ...base, status: "nomatch", note: `${open.length} unpaid GRNs, but no combination adds up to this amount`, open: open.slice(0, 30).map((g) => ({ id: g.id, date: g.date, amount: g.grnAmount, invoice: g.invoice })) };
    hit.forEach((g) => taken.add(g.id));
    return { ...base, status: "match", grns: hit.map((g) => ({ id: g.id, date: g.date, amount: g.grnAmount, invoice: g.invoice })) };
  });
}
