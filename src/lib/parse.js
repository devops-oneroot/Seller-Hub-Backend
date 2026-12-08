import { buyerSpecific } from "./buyerformats.js";
// Turns an email (subject + body + PDF/CSV text) into PO and GRN records.
// Tuned for the formats seen in the onerootoffice@ inbox:
//   PO  — Swiggy/Scootsy (no-reply.service@scootsy.com): "PO No : BLRPO169857", rows "1 1114 Chikoo … 08039010 78 100.00 80.00 6240.00"
//   GRN — Moksh / Jupiter Kart (procurement…@mokshepl.com / jupiterkart.in): "GRN No :- MBF000259142", "PO No :- MBFPO180974",
//         rows "… 213.00 699 604 170.00 102680.00" (MRP, expected qty, received qty, unit price, value)
//   GRN — Firstclub (infra@firstclub.co.in): "GRN ID: GRN-1102FFB6", "PO Number: PO-200BDA8E", "Buyer: Firstclub Technology PVT. LTD"
//   Older style IDs such as CPCKA27-PO-4795536 / ZHPKA27-GRN-4793316-1 are still recognised.
// Add new buyers' wording here when a field comes out empty.

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");
const num = (v) => parseFloat(String(v).replace(/,/g, ""));
const unique = (arr) => [...new Set(arr)];
const hasDigit = (s) => /\d/.test(s);

// ---------- dates ----------
// Accepts 2026-12-03, 3-12-2026 / 03/12/2026 (day first), 03 Dec 2026, Dec 5, 2026
export function parseDate(s) {
  if (!s) return null;
  let m;
  if ((m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  if ((m = s.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${pad(m[2])}-${pad(m[1])}`;
  if ((m = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3})[A-Za-z]*[\s,'-]+(\d{2,4})/))) {
    const mo = MON[m[2].toLowerCase()]; if (mo) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${pad(mo)}-${pad(m[1])}`;
  }
  if ((m = s.match(/([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})/))) {
    const mo = MON[m[1].toLowerCase()]; if (mo) return `${m[3]}-${pad(mo)}-${pad(m[2])}`;
  }
  return null;
}
const DATE_RX = "(\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|\\d{1,2}(?:st|nd|rd|th)?[\\s-]+[A-Za-z]{3,9}[\\s,'-]+\\d{2,4}|[A-Za-z]{3,9}\\s+\\d{1,2},?\\s+\\d{4})";
// Tries each label in order (most specific first); the date must be on the same line.
const dateAfter = (text, labels) => {
  for (const label of labels) {
    const m = text.match(new RegExp(`(?:${label})[^\\n\\d]{0,12}${DATE_RX}`, "i"));
    if (m) return parseDate(m[1]);
  }
  return null;
};
const addDays = (iso, days) => { const d = new Date(iso); d.setDate(d.getDate() + days); return d.toISOString().slice(0, 10); };

// ---------- amounts ----------
const amountAfter = (text, labels) => {
  for (const label of labels) {
    const m = text.match(new RegExp(`(?:${label})[^\\n\\d₹]{0,30}(?:₹|Rs\\.?|INR)?\\s*([\\d,]+(?:\\.\\d+)?)`, "i"));
    if (m) return num(m[1]);
  }
  return 0;
};
// "Total 18306.00 0.00 … 18306.00" / "Total: 699 604 102680.00 … 102680.00" → last number on the line (the grand total)
const totalLine = (text) => {
  const m = text.match(/(?:^|\n)\s*Total\s*:?\s+((?:[\d,]+(?:\.\d+)?\s*){2,})(?:\n|$)/i);
  if (!m) return { total: 0, nums: [] };
  const nums = m[1].trim().split(/\s+/).map(num);
  return { total: nums[nums.length - 1], nums };
};

// ---------- IDs ----------
const ID = "([A-Z0-9][A-Z0-9_/-]{4,})";
const PO_PATTERNS = [
  new RegExp(`\\b(?:PO\\s*(?:No|Number|#)|Purchase\\s*order\\s*(?:No|Number)?)\\.?\\s*[:\\-]*\\s*${ID}`, "gi"),
  /(?<![A-Z0-9])([A-Z]{2,5}PO\d{4,})(?![A-Z0-9])/g,        // BLRPO169857, MBFPO181203 (also inside "Bengaluru_BLRPO169472")
  /\b(PO-[A-Z0-9]{6,})\b/g,                                   // PO-200BDA8E
  /\b([A-Z][A-Z0-9]{2,}-PO-\d{4,})\b/g,                       // CPCKA27-PO-4795536
];
const GRN_PATTERNS = [
  new RegExp(`\\bGRN\\s*(?:No|Number|ID|#)\\.?\\s*[:\\-]*\\s*${ID}`, "gi"),
  /\b(GRN-[A-Z0-9]{6,})/g,                                    // GRN-1102FFB6
  /\b([A-Z][A-Z0-9]{2,}-GRN-\d{4,}(?:-\d+)?)\b/g,             // ZHPKA27-GRN-4793316-1
];
function findIds(text, patterns) {
  const out = [];
  for (const rx of patterns) for (const m of text.matchAll(rx)) {
    const id = m[1].replace(/[.,;:_/-]+$/, "").toUpperCase();
    if (hasDigit(id) && id.length <= 30) out.push(id);
  }
  // Drop IDs that are another ID with junk glued on (PDF text like "GRN-1102FFB6GRN").
  const ids = unique(out);
  return ids.filter((id) => !ids.some((o) => o !== id && id.startsWith(o) && /^[A-Z]+$/.test(id.slice(o.length))));
}

// ---------- product rows ----------
// Scootsy PO: "1 1114 Chikoo (Sapota) 1.00 kg 08039010 78 100.00 80.00 6240.00 …"  (code, name, HSN, qty, MRP, cost, value)
function scootsyPoRows(doc) {
  const rx = /(?:^|\n)\s*\d{1,3}\s+\d{3,7}\s*\n?([\s\S]{2,160}?)\s+\d{8}\s+(\d+(?:\.\d+)?)\s+(\d+\.\d{2})\s+(\d+\.\d{2})\s+(\d+\.\d{2})/g;
  return [...doc.matchAll(rx)].map((m) => {
    const name = m[1].replace(/\s+/g, " ").trim();
    const unit = /\bkg\b/i.test(name) ? "Kilogram" : /\bg\b/i.test(name) ? "Pack" : "Piece";
    return [name, num(m[4]), unit, num(m[2])];
  });
}
// Moksh / Jupiter Kart GRN: "1 3903 Indian Litchi … 3903 CROSSDOCK… 213.00 699 604 170.00 102680.00" (MRP, exp qty, recv qty, price, value)
// "Exp Qty" is the PO's ordered quantity and is repeated on every lot row of the same SKU,
// so rows are merged per SKU: ordered qty counted once, received qty added up.
function mokshGrnRows(doc) {
  const rx = /(?:^|\n)\s*\d{1,3}\s+(\d{3,7})\s+([\s\S]{2,160}?)\s+\1\s+\S+(?:\s+[A-Z]{2,}\d{6,})?\s+(\d+\.\d{2})\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+\.\d{2})\s+(\d+\.\d{2})/g;
  const bySku = new Map();
  for (const m of doc.matchAll(rx)) {
    const cur = bySku.get(m[1]);
    if (cur) cur[4] += num(m[5]);
    else bySku.set(m[1], [m[2].replace(/\s+/g, " ").trim(), num(m[6]), "Unit", num(m[4]), num(m[5])]);
  }
  return [...bySku.values()];
}
// Firstclub GRN: "1 SKU25182810 Members pick Yellaki Banana 500 g 195677 PIECES 142.00 142.00 142.00 0.00 1000.00 64.00 9088.00 -"
function firstclubGrnRows(doc) {
  const rx = /(?:^|\n)\s*\d{1,3}\s+SKU\d+\s+([\s\S]{2,160}?)\s+\d+\s+(PIECES|KG|KGS|GMS|UNITS?|BOX(?:ES)?)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/g;
  return [...doc.matchAll(rx)].map((m) => {
    const net = num(m[5]), rejected = num(m[6]);
    return [m[1].replace(/\s+/g, " ").trim(), num(m[8]), m[2] === "PIECES" ? "Piece" : m[2], net + rejected, net];
  });
}
// Generic fallback: "<name> ₹85 / Kilogram 500 [480]"
function genericRows(text, grn) {
  const out = [];
  for (const line of text.split(/\n/)) {
    const m = line.match(/^\s*(.{6,120}?)\s+(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d+)?)\s*\/?\s*(Kilogram|Kg|Count|Pc|Pcs|Piece|Unit|Box|Crate)s?\b[^\d]*([\d,]+(?:\.\d+)?)(?:[^\d\n]+([\d,]+(?:\.\d+)?))?/i);
    if (m) out.push(grn ? [m[1].trim(), num(m[2]), m[3], num(m[4]), num(m[5] ?? m[4])] : [m[1].trim(), num(m[2]), m[3], num(m[4])]);
  }
  return out;
}

// ---------- who sent it (buyer) ----------
const sellerNames = () => (process.env.SELLER_NAMES || "ENP FARMS,ENP FARMS PRIVATE LIMITED,Oneroot").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const isSeller = (name) => { const n = name.toLowerCase(); return sellerNames().some((s) => n.includes(s) || s.includes(n)); };
const LEGAL = "(?:India\\s+)?(?:Private Limited|Pvt\\.? ?Ltd\\.?|Limited|Ltd\\.?|LLP)";
const COMPANY = new RegExp(`([A-Z][A-Za-z0-9&.,'() -]{1,70}?\\b(?:(?:Technologies|Technology|Retail|Commerce|Ventures|Enterprises|Marketplace)(?:\\s+${LEGAL})?|${LEGAL}))(?![A-Za-z])`, "i");
const tidy = (s) => s.replace(/\s+/g, " ").replace(/^[\s:,\-]+|[\s:,\-]+$/g, "").trim();
const GSTIN = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d])\b/;
const PLATFORMS = { "scootsy.com": "Swiggy Instamart", "swiggy.in": "Swiggy", "external.swiggy.in": "Swiggy", "mokshepl.com": "Moksh Enterprises", "jupiterkart.in": "Jupiter Kart", "zeptonow.com": "Zepto", "ninjacart.com": "Ninjacart", "firstclub.co.in": "Firstclub", "bigbasket.com": "BigBasket", "blinkit.com": "Blinkit" };

// Order of trust: a company right after a buyer/billing label > first company named in the document
// (that isn't you) > the same in the email body > sender name > sender domain.
export function detectBuyer(msg) {
  const LABEL = /(?:^|\n)\s*(?:Buyer(?:'s)?(?: name| details)?|Bill(?:ed)? ?To|Billing (?:name|address|entity)|Purchaser|Ordered by|Customer(?: name)?|Issued by|Invoice to|Company name)\b[^\n]*/gi;
  const companyIn = (s) => { const c = s.match(COMPANY); return c && !isSeller(c[1]) ? tidy(c[1]) : null; };
  const gstinAfter = (text, name) => { const i = text.indexOf(name); return ((i >= 0 ? text.slice(i, i + 600) : "").match(GSTIN) || [])[1] || ""; };
  const fromText = (text, where) => {
    if (!text) return null;
    for (const m of text.matchAll(LABEL)) {
      const after = text.slice(m.index, m.index + 400).split("\n").slice(0, 5).join("\n"); // label line + next lines
      for (const line of after.split("\n")) { const c = companyIn(line.replace(/^.*?(?:Buyer|Bill(?:ed)? ?To|Billing \w+|Purchaser|Customer)\s*:?/i, "")); if (c) return { buyer: c, buyerFrom: `${where} (labelled)`, buyerGstin: gstinAfter(text, c) }; }
    }
    for (const line of text.split("\n").slice(0, 80)) {
      const c = companyIn(line);
      if (c) return { buyer: c, buyerFrom: where, buyerGstin: gstinAfter(text, c) };
    }
    return null;
  };
  const domain = ((msg.from || "").match(/@([\w.-]+)/) || [])[1] || "";
  const platform = PLATFORMS[domain.replace(/^.*?([\w-]+\.[\w.]+)$/, "$1")] || PLATFORMS[domain] || "";
  const found = fromText(msg.docText, "attached document") || fromText(msg.text, "email");
  if (found) return { ...found, platform };
  // A sender's display name is usually a person, so it is never used as the buyer.
  if (domain) {
    const org = domain.replace(/^(mail|email|notifications?|alerts?|noreply)\./, "").split(".")[0];
    return { buyer: platform || org.charAt(0).toUpperCase() + org.slice(1), buyerFrom: "sender domain", buyerGstin: "", platform };
  }
  return { buyer: "", buyerFrom: "", buyerGstin: "", platform };
}

// ---------- main ----------
export function parseEmail(msg) {
  const doc = msg.docText || "";
  const text = `${msg.subject}\n${msg.text}`; // msg.text already includes the PDF/CSV text
  const source = { messageId: msg.id, threadId: msg.threadId, subject: msg.subject, from: msg.from, emailDate: msg.date, emailTime: msg.time, attachments: msg.attachments.map(({ id, filename }) => ({ id, filename })) };
  // More Retail, Ninjacart and KPN have their own layouts (see buyerformats.js).
  const special = buyerSpecific(msg, source);
  if (special) return special;

  const grnIdsFound = findIds(text, GRN_PATTERNS);
  const grnIds = grnIdsFound.length > 1 ? [] : grnIdsFound; // same rule for GRNs
  const isGrnMail = grnIds.length > 0 || /\b(GRN|goods\s*receip?t)\b/i.test(msg.subject);
  const allPoIds = findIds(text, PO_PATTERNS);
  // In a GRN mail the PO number is a reference to an existing PO, not a new PO.
  // A mail listing several POs (reminders, "missing invoice copy" requests…) only refers to them: it creates nothing.
  const poIds = isGrnMail || allPoIds.length > 1 ? [] : allPoIds;
  const single = (poIds.length + grnIds.length) === 1; // field values are only trusted when the mail is about one document
  const buyer = detectBuyer(msg);
  const { total, nums } = totalLine(doc || text);

  const pos = poIds.map((id) => {
    const items = scootsyPoRows(doc).length ? scootsyPoRows(doc) : genericRows(text, false);
    // "BLR FNV1 SG-MBFPO181203-ENP FARMS…" → delivery location is the part of the subject before the PO number
    const subjLoc = (msg.subject.split(new RegExp(`[-_ ]*${id}`, "i"))[0] || "").replace(/^(re|fw|fwd):\s*/i, "").trim();
    const terms = (text.match(/Payment\s*Terms?\s*[:\-]*\s*(\d{1,3})\s*Days?/i) || [])[1];
    return {
      id,
      skus: items.length || +((text.match(/(?:SKUs?|No\.? of items|Line items)[^\n\d]{0,20}(\d+)/i) || [])[1]) || 1,
      weight: amountAfter(text, ["Net weight", "Total weight"]) || 0,
      deliverBy: dateAfter(text, ["Expected Delivery Date", "Delivery Date", "Deliver(?:y)? by", "Expected delivery", "PO Expiry Date", "Valid till"]) || msg.date,
      expiryDate: dateAfter(text, ["PO Expiry Date", "Expiry Date", "Valid till"]),
      poDate: dateAfter(text, ["PO Date"]) || msg.date,
      paymentTermsDays: terms ? +terms : null,
      amount: total || amountAfter(text, ["PO amount", "PO value", "Total amount", "Grand total", "Order value"]) || items.reduce((s, [, p, , q]) => s + p * q, 0),
      location: subjLoc && subjLoc.length <= 40 && !isSeller(subjLoc) ? subjLoc : ((text.match(/(?:Warehouse|Deliver(?:y)?\s*(?:at|to|location))\s*[:\-]+\s*([A-Z][A-Za-z0-9 _-]{2,30})/i) || [])[1] || "").trim(),
      items,
      ...buyer,
      source,
    };
  });

  const grns = grnIds.map((id) => {
    const poNum = (id.match(/GRN-(\d{5,})/) || [])[1];
    const poId = allPoIds.find((p) => poNum && p.endsWith(poNum)) || (allPoIds.length === 1 ? allPoIds[0] : "");
    let items = mokshGrnRows(doc);
    if (!items.length) items = firstclubGrnRows(doc);
    if (!items.length) items = genericRows(text, true);
    const grnAmount = amountAfter(text, ["Total GRN Value", "GRN amount", "GRN value", "Accepted amount", "Payable amount", "Net payable"]) || total || items.reduce((s, [, p, , , q]) => s + p * q, 0);
    const ordered = Math.round(items.reduce((s, [, p, , q]) => s + p * q, 0) * 100) / 100; // value of the PO quantities
    const invoice = ((text.match(/Invoice\s*(?:No|Number|#)\.?\s*[:\-]*\s*([A-Z0-9][A-Z0-9/\-]*)/i) || [])[1] || "").replace(/^N\/?A$/i, "");
    return {
      id,
      poId,
      invoice,
      grnAmount,
      // Your own invoice is usually attached ("Sub Total 5,29,110.00"); otherwise assume invoiced = accepted.
      invoiceAmount: amountAfter(text, ["Invoice amount", "Invoice value", "Invoice total", "Sub Total"]) || grnAmount,
      orderedAmount: ordered || null,
      date: dateAfter(text, ["GRN Date", "GRN done on", "Received on", "Receipt date", "Indent Date"]) || msg.date,
      acceptedQty: items.length ? items.reduce((s, r) => s + (r[4] || 0), 0) : nums.length >= 3 ? nums[1] : 0,
      expectedQty: items.length ? items.reduce((s, r) => s + (r[3] || 0), 0) : nums.length >= 3 ? nums[0] : 0,
      paymentDate: dateAfter(text, ["Payment date", "Paid on", "Payment made on", "Payment due", "Expected payment", "Payment scheduled"]),
      paid: /\b(payment (?:has been )?(?:made|processed|credited|completed)|paid on|UTR\s*(?:no|number)?\s*[:\-]?\s*[A-Z0-9]{8,})\b/i.test(text),
      items,
      ...buyer,
      source,
    };
  });

  // Firstclub's older "GRN Completion Notification - GRN #141639 | PO #186439" mails: same GRN numbers as its
  // "GRN Completed — GRN-141639 | ... | PO: 186439" mails, so use the GRN- form and put the PO number where it belongs.
  const fc = /GRN Completion Notification - GRN #(\d+) \| PO #(\d+)/.exec(msg.subject || "");
  if (fc && /@firstclub\.co\.in/i.test(msg.from || "")) for (const g of grns) {
    if (g.id === fc[1]) g.id = `GRN-${fc[1]}`;
    if (g.invoice === fc[2]) g.invoice = "";
    if (!g.poId) g.poId = fc[2];
  }
  return { pos, grns };
}

// Gmail search used to find candidate mails. Override with GMAIL_QUERY in backend/.env.
export const DEFAULT_QUERY = '("purchase order" OR "PO No" OR GRN OR "goods receipt" OR "payment advice") -in:chats';

export { addDays };
