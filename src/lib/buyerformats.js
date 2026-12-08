// Buyer-specific email formats the generic parser cannot read:
//   More Retail    (docs@more.in)                   "GRN Details" mail with a Goods Receiving Note PDF
//   Ninjacart      (fk_alerts2@ninjacart.com)       daily "GRN details" mail: Excel of POs (PO qty, GRN qty, value per SKU)
//   Ninjacart      (nc_vendor_mailer@ninjacart.com) "GRN Payments Details": Excel ledger of every GRN with paid value/date
//   KPN Farm Fresh (transactions@ / vendor.support@kpnfarmfresh.com) PO PDF, and payment advices listing the bills paid
// Each returns { pos, grns } in the same shape parseEmail produces, or null when the mail is not one of these.

export const BUYERS = { more: "MORE RETAIL PRIVATE LIMITED", ninjacart: "NINJACART", kpn: "KPN FARM FRESH PRIVATE LIMITED" };
const num = (s) => +String(s ?? "").replace(/[^\d.-]/g, "") || 0;
const ymd = (s) => {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/(\d{2})[/-](\d{2})[/-](\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const sender = (msg) => ((msg.from || "").match(/[\w.+-]+@[\w.-]+/) || [""])[0].toLowerCase();

// Rows of the Excel sheet (see xlsxToText in google.js) whose header has all the given columns, as objects.
export function sheetRows(text, must) {
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].split("\t").map((h) => h.trim());
    if (!must.every((c) => head.includes(c))) continue;
    const out = [];
    for (const l of lines.slice(i + 1)) {
      if (l.startsWith("## ")) break;
      const c = l.split("\t");
      if (c.length < 2) continue;
      out.push(Object.fromEntries(head.map((h, j) => [h, (c[j] ?? "").trim()])));
    }
    return out;
  }
  return [];
}

function moreGrn(msg, source) {
  const t = msg.docText || "";
  const id = t.match(/\bGRN:\s*(\d{6,})/)?.[1];
  if (!id) return null;
  // "1 101475402 Dragon Fruit Red\nFlesh 08105000 7447540200000 999.0 34.0 EA 457.0 457.0 0% 0.0 15538.0"
  const items = [...t.matchAll(/(?:^|\n)\s*\d{1,3}\s+\d{6,}\s+([\s\S]{2,120}?)\s+(\d{8})\s+\d{8,14}\s+[\d.]+\s+([\d.]+)\s+([A-Z]{2,4})\s+([\d.]+)\s+([\d.]+)\s+[\d.]+%\s+[\d.]+\s+([\d.]+)/g)]
    .map((m) => [m[1].replace(/\s+/g, " ").trim(), num(m[3]), m[4] === "EA" ? "Piece" : m[4], num(m[5]), num(m[6]), m[2]]);
  const grnAmount = num(t.match(/Grand Total:\s*₹?\s*([\d,]+(?:\.\d+)?)/)?.[1]) || items.reduce((s, r) => s + r[1] * r[4], 0);
  return { pos: [], grns: [{
    id, poId: t.match(/\bPO:\s*(\d{5,})/)?.[1] || "", invoice: t.match(/Vendor Invoice No:\s*([A-Z0-9/-]+)/i)?.[1] || "",
    grnAmount, invoiceAmount: grnAmount, orderedAmount: Math.round(items.reduce((s, r) => s + r[1] * r[3], 0) * 100) / 100 || null,
    date: ymd(t.match(/GRN Date:\s*([\d-]{10})/)?.[1]) || msg.date,
    location: (t.match(/Shipping Address:\s*\n?\s*\d*,?\s*([^\n,]{3,40})/)?.[1] || "").trim(),
    acceptedQty: items.reduce((s, r) => s + r[4], 0), expectedQty: items.reduce((s, r) => s + r[3], 0),
    paid: false, items, buyer: BUYERS.more, buyerFrom: "More Retail GRN", buyerGstin: "", platform: "More Retail", source,
  }] };
}

function ninjacartPos(msg, source) {
  const rows = sheetRows(msg.docText, ["poid", "Sku", "PO_Qty"]);
  if (!rows.length) return null;
  const by = new Map();
  for (const r of rows) { if (!by.has(r.poid)) by.set(r.poid, []); by.get(r.poid).push(r); }
  const pos = [];
  for (const [poid, list] of by) {
    const items = list.map((r) => { const q = num(r.GRN_Qty), v = num(r.Total_Value); return [r.Sku, q ? Math.round((v / q) * 100) / 100 : 0, /pcs/i.test(r.Kgs_Pcs) ? "Piece" : "Kilogram", num(r.PO_Qty)]; });
    const day = ymd(list[0].podate) || msg.date;
    pos.push({ id: poid, skus: items.length, weight: 0, deliverBy: day, poDate: day, amount: Math.round(list.reduce((s, r) => s + num(r.Total_Value), 0) * 100) / 100,
      location: list[0].Facility || "", items, buyer: BUYERS.ninjacart, buyerFrom: "Ninjacart GRN details", buyerGstin: "", platform: "Ninjacart", source });
  }
  return { pos, grns: [] };
}

function ninjacartLedger(msg, source) {
  const rows = sheetRows(msg.docText, ["POID", "GRNID", "GRNTotal"]);
  if (!rows.length) return null;
  const grns = rows.filter((r) => r.GRNID && num(r.GRNTotal)).map((r) => ({
    id: r.GRNID, poId: r.POID, invoice: "", grnAmount: num(r.GRNTotal), invoiceAmount: num(r.GRNTotal), date: ymd(r.DeliveryDate) || msg.date,
    location: r.PO_Facility || "", netPayable: num(r.Net_Payable_Amount) || null,
    deductions: Math.round((num(r.GRNTotal) - num(r.Net_Payable_Amount)) * 100) / 100 || 0,
    paid: false, items: [], buyer: BUYERS.ninjacart, buyerFrom: "Ninjacart payment ledger", buyerGstin: "", platform: "Ninjacart", source,
  }));
  return { pos: [], grns };
}

// Ninjacart "Payment Advice" mail: HTML table PO_Date, City, Facility, VendorId, POID, GRNID, Paid_Value, UTR_NO, Paid_Date.
// Covers GRNs paid after the last monthly ledger, so each row is also a GRN record (amount = amount paid).
export function ninjacartAdviceRows(html) {
  const out = [];
  for (const r of String(html || "").matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const c = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => x[1].replace(/<[^>]+>/g, "").trim());
    if (c.length >= 9 && /^\d{4}-\d{2}-\d{2}/.test(c[0]) && /^\d+$/.test(c[5])) out.push({ poDate: c[0].slice(0, 10), facility: c[2], poId: c[4], grnId: c[5], amount: num(c[6]), utr: c[7], paidOn: c[8].slice(0, 10) });
  }
  if (!out.length) { // the mail body already flattened to text: one cell per line after the "Paid_Date" header
    const i = String(html || "").indexOf("Paid_Date");
    const t = i < 0 ? [] : String(html).slice(i + 9).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    for (let k = 0; k + 8 < t.length && /^\d{4}-\d{2}-\d{2}$/.test(t[k]); k += 9)
      if (/^\d+$/.test(t[k + 5])) out.push({ poDate: t[k], facility: t[k + 2], poId: t[k + 4], grnId: t[k + 5], amount: num(t[k + 6]), utr: t[k + 7], paidOn: t[k + 8].slice(0, 10) });
  }
  return out;
}
function ninjacartAdvice(msg, source) {
  const rows = ninjacartAdviceRows(msg.text);
  if (!rows.length) return null;
  return { pos: [], grns: rows.map((r) => ({ id: r.grnId, poId: r.poId, invoice: "", grnAmount: r.amount, invoiceAmount: r.amount, date: r.poDate, location: r.facility, paid: false, items: [],
    buyer: BUYERS.ninjacart, buyerFrom: "Ninjacart payment advice", buyerGstin: "", platform: "Ninjacart", source, fromPaymentAdvice: true })) };
}

// KPN PO PDF lines: "16POMEGRANATE 11 Kgs171 08072000 260.01 4160.16" = qty, product + serial no, uom + code, HSN, rate, amount.
function kpnPo(msg, source) {
  const t = msg.docText || "";
  const id = t.match(/Date\s*\n\s*(\d{3,})\s*\n\s*([\d-]{10}):?\s*\n\s*:?PO no/i);
  if (!id) return null;
  const items = []; let sno = 0;
  for (const line of t.split("\n")) {
    const m = line.trim().match(/^(\d+(?:\.\d+)?)(\D.*?)(Kgs|Kg|Nos|Box|Pcs|Pkt)(\d+)\s+(\d{8})\s+([\d.]+)\s+([\d.]+)$/);
    if (!m) continue;
    sno++;
    let name = m[2].trim();
    if (name.endsWith(String(sno))) name = name.slice(0, -String(sno).length).trim();
    items.push([name, num(m[6]), /kg/i.test(m[3]) ? "Kilogram" : m[3] === "Box" ? "Box" : "Piece", num(m[1])]);
  }
  const poDate = ymd(id[2]);
  return { pos: [{ id: `KPN-${id[1]}`, skus: items.length, weight: 0, poDate, deliverBy: poDate, amount: Math.round(items.reduce((s, r) => s + r[1] * r[3], 0) * 100) / 100,
    location: "KPN DC, Safal Market", items, buyer: BUYERS.kpn, buyerFrom: "KPN purchase order", buyerGstin: "29AAECK6393H1Z2", platform: "KPN Farm Fresh", source }], grns: [] };
}

// KPN sends no GRN mail: each bill in its payment advice ("ENP-1502 21/11/2026 ₹22,737.42 ₹22,737.42") becomes a GRN record.
function kpnBills(msg, source) {
  const rows = [...(msg.text || "").matchAll(/\b(ENP-\d+)\s+(\d{2}\/\d{2}\/\d{4})\s+₹?\s*([\d,]+\.\d{2})\s+₹?\s*([\d,]+\.\d{2})/g)];
  if (!rows.length) return null;
  const uniq = new Map(rows.map((m) => [m[1], m]));
  return { pos: [], grns: [...uniq.values()].map((m) => ({
    id: `KPN-${m[1]}`, poId: "", invoice: m[1], grnAmount: num(m[3]), invoiceAmount: num(m[3]), date: ymd(m[2]), paid: false, items: [],
    buyer: BUYERS.kpn, buyerFrom: "KPN payment advice", buyerGstin: "29AAECK6393H1Z2", platform: "KPN Farm Fresh", source, fromPaymentAdvice: true,
  })) };
}

export function buyerSpecific(msg, source) {
  const from = sender(msg);
  if (from.endsWith("@more.in") && /Goods Receiving Note/i.test(msg.docText || "")) return moreGrn(msg, source) || { pos: [], grns: [] };
  if (from.endsWith("@more.in")) return { pos: [], grns: [] }; // payment advices: read by mailpay.js, they create nothing here
  if (from === "fk_alerts2@ninjacart.com") return ninjacartPos(msg, source) || { pos: [], grns: [] };
  if (from === "nc_vendor_mailer@ninjacart.com") return ninjacartLedger(msg, source) || ninjacartAdvice(msg, source) || { pos: [], grns: [] };
  if (from.endsWith("@kpnfarmfresh.com")) return (/PURCHASE ORDER/.test(msg.docText || "") && kpnPo(msg, source)) || kpnBills(msg, source) || { pos: [], grns: [] };
  return null;
}
