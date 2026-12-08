// All changes to the hub's data, as plain functions on a mutable draft.
// They run on the server (lib/server/db.js), so every user and the background Gmail sync share one copy.
import { SEED } from "./seed.js";

export function seedState() {
  return {
    outletId: SEED.outlets[0]?.id ?? null,
    outlets: SEED.outlets,
    user: SEED.user,
    users: SEED.users.slice(),
    pos: SEED.pos.map(([id, skus, weight, deliverBy, amount, location, status]) => ({ id, skus, weight, deliverBy, amount, location, status, direct: false })),
    poItems: { ...SEED.poItems },
    grns: SEED.grns.map(([id, invoice, grnAmount, invoiceAmount, date, status]) => ({ id, invoice, grnAmount, invoiceAmount, date, status, paymentDate: null })),
    grnItems: { ...SEED.grnItems },
    locations: { ...SEED.locations },
    catalogue: SEED.catalogue.slice(),
    vendors: [],
    orders: [],
    commissions: {},
  };
}

// One spelling per buyer: "Firstclub technology pvt. Ltd" and "Firstclub Technology PVT. LTD" → "FIRSTCLUB TECHNOLOGY PRIVATE LIMITED".
export const normBuyer = (s) => String(s || "").replace(/\s+/g, " ").trim().toUpperCase()
  .replace(/\bPVT\.?\s*LTD\.?(?=\s|$|,)/g, "PRIVATE LIMITED").replace(/\bPVT\.?(?=\s|$|,)/g, "PRIVATE").replace(/\bLTD\.?(?=\s|$|,)/g, "LIMITED")
  .replace(/\s*,\s*$/, "").replace(/\.$/, "");

// Only non-empty values from an email overwrite what is stored.
const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "" && v !== 0));
const today = () => new Date().toISOString().slice(0, 10);
const find = (list, id) => { const x = list.find((r) => r.id === id); if (!x) throw new Error(`${id} not found`); return x; };

export const ACTIONS = {
  setPO(d, { id, status }) { find(d.pos, id).status = status; },
  // Set by the accounts team from the GRN list. Keeps the due date; remembers it was set by hand so re-syncs do not override it.
  setPaid(d, { id, paid }) { const g = find(d.grns, id); g.paid = !!paid; g.paidOn = paid ? today() : null; g.paidManual = true; },
  markPaid(d, { id }) { const g = find(d.grns, id); g.paid = true; g.paymentDate = today(); },
  addPO(d, { po }) {
    if (!po?.id) throw new Error("PO ID is required");
    if (d.pos.some((p) => p.id === po.id)) throw new Error("That PO ID already exists");
    d.pos.unshift(po);
  },
  // Drops everything imported from email (users/outlets/manual POs kept), e.g. before a clean re-import.
  clearImported(d) {
    d.pos = d.pos.filter((p) => !p.source);
    d.grns = d.grns.filter((g) => !g.source);
    for (const k of Object.keys(d.poItems)) if (!d.pos.some((p) => p.id === k)) delete d.poItems[k];
    for (const k of Object.keys(d.grnItems)) if (!d.grns.some((g) => g.id === k)) delete d.grnItems[k];
  },
  addUser(d, { user }) { d.users.push(user); },
  removeUser(d, { index }) { d.users.splice(index, 1); },
  updateUser(d, { email, changes }) { const u = d.users.find((x) => x.email?.toLowerCase() === email); if (!u) throw new Error("User not found"); Object.assign(u, changes); },
  setUserRole(d, { email, role }) { const u = d.users.find((x) => x.email?.toLowerCase() === email); if (u) u.role = role; },
  removeUserByEmail(d, { email, index }) { const i = email ? d.users.findIndex((u) => u.email?.toLowerCase() === email) : index; if (i >= 0) d.users.splice(i, 1); },
  // Vendor onboarding: contact details, products supplied and their seasons.
  saveVendor(d, { vendor }) {
    if (!vendor?.name?.trim()) throw new Error("Vendor name is required");
    d.vendors ||= [];
    const v = { ...vendor, name: vendor.name.trim(), products: (vendor.products || []).filter((p) => p.name?.trim()) };
    const i = v.id ? d.vendors.findIndex((x) => x.id === v.id) : -1;
    if (i >= 0) d.vendors[i] = { ...d.vendors[i], ...v, updatedAt: new Date().toISOString() };
    else d.vendors.unshift({ ...v, id: "V" + Date.now().toString(36).toUpperCase(), createdAt: new Date().toISOString() });
  },
  // Buyer requirement sheets (WhatsApp group screenshots). One list per buyer per day: saving again replaces it.
  saveOrder(d, { order }) {
    const buyer = normBuyer(order?.buyer);
    if (!buyer) throw new Error("Pick the buyer");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(order?.date || "")) throw new Error("Pick the order date");
    const items = (order.items || []).filter((i) => String(i.name || "").trim() && +i.qty > 0).map((i) => ({ code: String(i.code || ""), name: String(i.name).trim(), hpId: String(i.hpId || ""), uom: String(i.uom || ""), qty: +i.qty, ...(i.sent !== undefined && i.sent !== "" && i.sent !== null ? { sent: +i.sent } : {}) }));
    if (!items.length) throw new Error("Add at least one item");
    d.orders ||= [];
    const id = order.id || `WA-${buyer.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 12)}-${order.date}`;
    const rec = { id, buyer, date: order.date, items, grnId: order.grnId || "", channel: order.channel || "Upload", savedAt: new Date().toISOString() };
    const i = d.orders.findIndex((o) => o.id === id || (o.buyer === buyer && o.date === order.date));
    if (i >= 0) d.orders[i] = { ...d.orders[i], ...rec }; else d.orders.unshift(rec);
    d.orders.sort((a, b) => b.date.localeCompare(a.date));
  },
  linkOrder(d, { id, grnId }) { const o = (d.orders || []).find((x) => x.id === id); if (!o) throw new Error("Order not found"); o.grnId = grnId || ""; o.grnManual = true; },
  // What we actually dispatched against an item (when the full requirement could not be supplied).
  setOrderSent(d, { id, index, sent }) {
    const o = (d.orders || []).find((x) => x.id === id); if (!o?.items[index]) throw new Error("Order item not found");
    if (sent === "" || sent === null || sent === undefined) delete o.items[index].sent; else o.items[index].sent = Math.max(0, +sent);
  },
  removeOrder(d, { id }) { d.orders = (d.orders || []).filter((o) => o.id !== id); },
  // Commission per buyer, a % with up to 2 decimals (can be negative), applied to the item rates on the hub invoice.
  setCommission(d, { buyer, pct }) {
    const key = normBuyer(buyer);
    if (!key) throw new Error("Buyer is required");
    d.commissions ||= {};
    if (pct === "" || pct === null || pct === undefined || +pct === 0) { delete d.commissions[key]; return; }
    const n = Number(pct);
    if (!Number.isFinite(n) || n < -100 || n > 100) throw new Error("Commission must be a number between -100 and 100");
    d.commissions[key] = Math.round(n * 100) / 100; // up to 2 decimals
  },
  // Payments read from a buyer's vendor portal, per invoice: marks the matching GRNs as paid (manual choices are kept).
  // Bank statement credits the user confirmed: each pays the listed GRNs (only those not already paid).
  applyBankPayments(d, { matches = [] }) {
    let marked = 0;
    for (const m of matches) for (const id of m.grnIds || []) {
      const g = d.grns.find((x) => x.id === id);
      if (!g || g.paid) continue;
      g.paid = true; g.paidOn = m.date; g.paymentRef = m.ref || g.paymentRef;
      const adv = m.portal === "advice"; // HDFC advices pay the GRN less 0.1% TDS
      g.portalPayment = { portal: adv ? "HDFC advice (matched by hand)" : "Bank statement", amount: adv ? Math.round(g.grnAmount * 99.9) / 100 : +g.grnAmount || 0, ...(adv ? { tds: Math.round(g.grnAmount * 0.1) / 100 } : {}), paidOn: m.date, paymentNo: "", utr: m.ref || "", narration: String(m.narration || "").slice(0, 160), credit: +m.amount || 0 };
      marked++;
    }
    return { marked };
  },
  // GRN records made from payment advices, for invoices the buyer paid but never sent a GRN for (More Retail).
  // A record is dropped once a real GRN with the same invoice number exists, so the payment moves to that GRN.
  addAdviceGrns(d, { grns = [] }) {
    const key = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const real = (rec) => d.grns.find((g) => !g.fromPaymentAdvice && g.buyer === rec.buyer && key(g.invoice) && key(rec.invoice).startsWith(key(g.invoice)));
    let added = 0, removed = 0;
    d.grns = d.grns.filter((g) => { if (g.fromPaymentAdvice && /^MORE-INV-/.test(g.id) && real(g)) { removed++; return false; } return true; });
    for (const rec of grns) { if (d.grns.some((g) => g.id === rec.id) || real(rec)) continue; d.grns.unshift({ ...rec, importedAt: new Date().toISOString() }); added++; }
    return { added, removed };
  },
  // One-off data fixes: { remove: [GRN ids], set: { id: { field: value } } }.
  fixGrns(d, { remove = [], set = {} }) {
    const rm = new Set(remove);
    const n = d.grns.length; d.grns = d.grns.filter((g) => !rm.has(g.id));
    for (const id of rm) if (d.grnItems) delete d.grnItems[id];
    let changed = 0;
    for (const [id, f] of Object.entries(set)) { const g = d.grns.find((x) => x.id === id); if (g) { Object.assign(g, f); changed++; } }
    return { removed: n - d.grns.length, changed };
  },
  // Removes POs, GRNs and buyer orders dated before `from`, except GRNs paid on or after `from` (their payment is kept)
  // and the POs of those GRNs. Runs after each payment check, so older GRNs are only removed once payments are matched.
  // { times: { poId: ISO time } }: the exact time each PO's email arrived (backfill for POs read before it was saved).
  setPoTimes(d, { times = {}, grnTimes = {} }) {
    let n = 0;
    for (const g of d.grns) { const t = grnTimes[g.id]; if (t && g.source && !g.source.app && g.source.emailTime !== t) { g.source = { ...g.source, emailTime: t }; n++; } }
    for (const p of d.pos) { const t = times[p.id]; if (t && p.source && !p.source.app && p.source.emailTime !== t) { p.source = { ...p.source, emailTime: t }; n++; } }
    return { updated: n };
  },
  pruneOld(d, { from }) {
    const old = (x) => !!x && String(x).slice(0, 10) < from;
    const paidOn = (g) => g.paidOn || g.portalPayment?.paidOn || "";
    const keepGrn = (g) => !old(g.date) || (g.paid && !old(paidOn(g)) && !!paidOn(g));
    const grns = d.grns.filter(keepGrn), poIds = new Set(grns.map((g) => g.poId).filter(Boolean));
    const pos = d.pos.filter((p) => !old(p.poDate || p.date) || poIds.has(p.id));
    const gone = { grns: d.grns.length - grns.length, pos: d.pos.length - pos.length };
    const keepG = new Set(grns.map((g) => g.id)), keepP = new Set(pos.map((p) => p.id));
    for (const id of Object.keys(d.grnItems || {})) if (!keepG.has(id) && d.grns.some((g) => g.id === id)) delete d.grnItems[id];
    for (const id of Object.keys(d.poItems || {})) if (!keepP.has(id) && d.pos.some((p) => p.id === id)) delete d.poItems[id];
    d.grns = grns; d.pos = pos;
    if (d.orders) { const n = d.orders.length; d.orders = d.orders.filter((o) => !old(o.date)); gone.orders = n - d.orders.length; }
    return gone;
  },
  // replace: this source's earlier marks that are not in this batch are undone (its matching is recomputed each run).
  applyPortalPayments(d, { portal, buyer, payments = [], replace = false }) {
    const key = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const byInv = new Map();
    // The same payment line can be read twice (two inboxes, or a re-sent mail): count it once.
    const uniq = new Map(payments.map((p) => [[key(p.grnId || p.invoice), p.utr, p.amount, p.paidOn].join("|"), p]));
    for (const p of uniq.values()) for (const k of new Set([key(p.grnId), key(p.invoice)].filter(Boolean))) { const cur = byInv.get(k) || { amount: 0, list: [] }; cur.amount += +p.amount || 0; cur.list.push(p); byInv.set(k, cur); }
    let marked = 0, matched = 0, partial = 0;
    for (const g of d.grns) {
      if (buyer && !normBuyer(g.buyer).includes(normBuyer(buyer))) continue;
      const hit = byInv.get(key(g.id)) || byInv.get(key(g.invoice));
      if (!hit) continue;
      matched++;
      // Another source (e.g. the portal) already recorded at least as much: keep it.
      if (g.portalPayment && g.portalPayment.portal !== portal && g.portalPayment.amount >= hit.amount - 1) continue;
      const wasMine = g.portalPayment?.portal === portal && g.paid && !g.paidManual && g.paymentRef === g.portalPayment.utr;
      const last = hit.list.slice().sort((a, b) => String(b.paidOn).localeCompare(String(a.paidOn)))[0];
      g.portalPayment = { portal, amount: Math.round(hit.amount * 100) / 100, paidOn: last.paidOn, tds: Math.round(hit.list.reduce((x, p) => x + (+p.tds || 0), 0) * 100) / 100 || undefined, paymentNo: [...new Set(hit.list.map((p) => p.paymentNo).filter(Boolean))].join(", "), utr: [...new Set(hit.list.map((p) => p.utr).filter(Boolean))].join(", ") };
      // A source can say outright that the bill is settled (Ninjacart "Fully Paid": net of its charges and TDS).
      const full = hit.list.some((p) => p.full) || hit.amount >= (+g.grnAmount || 0) - 1;
      if (!full) partial++;
      if (g.paid) { if (replace && wasMine) { g.paidOn = last.paidOn; g.paymentRef = g.portalPayment.utr; } continue; } // re-matched to another advice
      // A manual "Due" is overridden once the full amount is seen to have been paid.
      if (g.paidManual && full) delete g.paidManual;
      if (g.paidManual) continue;
      if (full) { g.paid = true; g.paidOn = last.paidOn; g.paymentRef = g.portalPayment.utr; marked++; }
    }
    let undone = 0;
    if (replace) for (const g of d.grns) {
      if (g.portalPayment?.portal !== portal || byInv.get(key(g.id))) continue;
      if (!g.paidManual && g.paid && g.paymentRef === g.portalPayment.utr) { g.paid = false; g.paidOn = null; g.paymentRef = ""; }
      delete g.portalPayment; undone++;
    }
    return { matched, marked, partial, undone };
  },
  // Re-applies the standard buyer spelling to everything stored.
  normalizeBuyers(d) { linkGrns(d); },
  removeVendor(d, { id }) { d.vendors = (d.vendors || []).filter((v) => v.id !== id); },
  setOutlet(d, { id }) { d.outletId = id; },
  addOutlet(d, { outlet }) { d.outlets.push(outlet); d.outletId = outlet.id; },

  // Merge POs/GRNs read from a Gmail account. Records are tagged with that account (owner).
  // Status changes made in the app are kept; email fields fill in or refresh the rest.
  importMail(d, { email, pos = [], grns = [] }) {
    let added = 0, updated = 0;
    for (const p of pos) {
      const { items, ...rec } = p;
      const cur = d.pos.find((x) => x.id === p.id);
      if (items?.length) d.poItems[p.id] = items;
      if (cur) { Object.assign(cur, pick(rec), { owner: cur.owner || email, source: rec.source }); updated++; }
      else { d.pos.unshift({ ...rec, owner: email, status: "Pending approval", direct: false, importedAt: new Date().toISOString() }); added++; }
    }
    for (const g of grns) {
      const { items, paid, ...rec } = g;
      const cur = d.grns.find((x) => x.id === g.id);
      if (items?.length) d.grnItems[g.id] = items.map(([n, pr, u, inv, q, ...rest]) => [n, pr, u, inv, q ?? inv, ...rest]);
      if (cur) { Object.assign(cur, pick(rec), { owner: cur.owner || email, source: rec.source, paid: cur.paidManual ? cur.paid : cur.paid || paid }); updated++; }
      else { d.grns.unshift({ ...rec, owner: email, status: "Confirmed", paid: !!paid, importedAt: new Date().toISOString() }); added++; }
    }
    linkGrns(d);
    return { added, updated };
  },

  // Merge POs/GRNs read from the Hyperpure seller portal (source.app). When the same document also came
  // by mail, the mail record is kept and the portal's values are stored in appCopy so differences show.
  importApp(d, { portal, owner, pos = [], grns = [] }) {
    let added = 0, updated = 0;
    const merge = (list, itemsMap, rec, items, fields) => {
      const cur = list.find((x) => x.id === rec.id);
      if (cur && cur.source && !cur.source.app) { // came by mail too
        cur.appCopy = Object.fromEntries(fields.map((k) => [k, rec[k]])); cur.appCopy.syncedAt = new Date().toISOString();
        if (!itemsMap[rec.id] && items?.length) itemsMap[rec.id] = items;
        updated++; return;
      }
      if (items?.length) itemsMap[rec.id] = items;
      if (cur) {
        const keep = { status: cur.status, paid: cur.paidManual ? cur.paid : rec.paid ?? cur.paid };
        // A payment found elsewhere (payment email, portal, bank statement) must not be undone by an app sync that has not caught up.
        const paidElsewhere = !cur.paidManual && cur.paid && !rec.paid ? { paid: true, paidOn: cur.paidOn, paymentRef: cur.paymentRef } : {};
        Object.assign(cur, rec, paidElsewhere, cur.paidManual ? { paid: cur.paid, paidManual: true, paidOn: cur.paidOn } : {}, ["Rejected", "Cancelled"].includes(keep.status) && !rec.forceStatus ? { status: keep.status } : {}); updated++;
      }
      else { list.unshift({ ...rec, owner, importedAt: new Date().toISOString() }); added++; }
    };
    for (const { items, ...rec } of pos) merge(d.pos, d.poItems, { ...rec, source: { app: true, portal, emailDate: rec.createdAt, subject: `${portal} PO ${rec.id}` } }, items, ["amount", "poDate", "deliverBy", "skus"]);
    for (const { items, ...rec } of grns) merge(d.grns, d.grnItems, { ...rec, source: { app: true, portal, emailDate: rec.createdAt, subject: `${portal} GRN ${rec.id}` } }, items, ["grnAmount", "invoiceAmount", "invoice", "date"]);
    linkGrns(d);
    return { added, updated };
  },
};

// Link each GRN to its PO: share the buyer and move the PO to (partially) delivered.
function linkGrns(d) {
    for (const r of [...d.pos, ...d.grns]) if (r.buyer) r.buyer = normBuyer(r.buyer);
    for (const o of d.orders || []) if (o.buyer) o.buyer = normBuyer(o.buyer);
    if (d.commissions) d.commissions = Object.fromEntries(Object.entries(d.commissions).map(([k, v]) => [normBuyer(k), v]));
    for (const g of d.grns.filter((x) => x.poId)) {
      const po = d.pos.find((p) => p.id === g.poId);
      if (!po) continue;
      if (!g.buyer && po.buyer) g.buyer = po.buyer;
      if (!po.buyer && g.buyer) po.buyer = g.buyer;
      // Expected payment = GRN date + the PO's payment terms (e.g. "Payment Terms : 7 Days"), unless the mail gave a date.
      if (!g.paymentDate && po.paymentTermsDays && g.date) {
        const d = new Date(g.date); d.setDate(d.getDate() + po.paymentTermsDays);
        g.paymentDate = d.toISOString().slice(0, 10);
      }
      if (["Rejected", "Cancelled", "Expired", "Delivered"].includes(po.status)) continue;
      // Compare what was SENT (invoiced) with the PO; items rejected at GRN do not make it a partial delivery.
      const mine = d.grns.filter((x) => x.poId === po.id);
      const sent = mine.reduce((s, x) => s + (x.invoiceAmount || x.grnAmount || 0), 0);
      const accepted = mine.reduce((s, x) => s + (x.grnAmount || 0), 0);
      po.receivedAmount = accepted;
      po.rejectedAmount = Math.max(0, Math.round((sent - accepted) * 100) / 100);
      po.status = !po.amount || sent >= po.amount * 0.98 ? "Delivered" : "Partially delivered";
    }
    d.pos.sort((a, b) => (b.source?.emailDate || b.deliverBy || "").localeCompare(a.source?.emailDate || a.deliverBy || ""));
    d.grns.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
}
