// Pulls POs and GRNs from the Hyperpure seller portal into the hub (tagged "App"). Read-only.
import { hp, hpEmail, login, vendorId } from "./hyperpure.js";
import { readIntegration, writeIntegration } from "./storage.js";
import { apply, DATA_FROM } from "./db.js";

const PORTAL = "Hyperpure";
const BUYER = "ZOMATO HYPERPURE PRIVATE LIMITED";
export const hpIntervalMinutes = () => Math.max(15, +process.env.HYPERPURE_SYNC_MINUTES || 60);
const PAGE = 50;

// Portal times are UTC; Hyperpure dates are Indian dates ("2026-12-03T18:30:00Z" = 4 Dec IST).
const ist = (iso) => (iso && !String(iso).startsWith("0001") ? new Date(Date.parse(iso) + 330 * 60e3).toISOString().slice(0, 10) : null);
const round = (n) => Math.round((+n || 0) * 100) / 100;
const STATUS = { CANCELLED: "Cancelled", REJECTED: "Rejected", EXPIRED: "Expired", COMPLETED: "Delivered" };
const isPaidStatus = (s) => /^(PAID|SUCCESS|COMPLETED|SETTLED)$/i.test(s || "");

export function toHub(p) {
  const items = p.purchase_order_items || [];
  const unit = (i) => (i.product_measurement_unit || "").replace(/^Count$/, "Nos");
  const pay = p.purchase_order_payment || {};
  const paid = isPaidStatus(p.po_payment_status) || isPaidStatus(pay.po_payment_status);
  const wh = p.warehouse_details || {};
  const po = {
    id: p.purchase_order_number,
    buyer: BUYER,
    buyerGstin: wh.gstin || "",
    amount: round(p.po_amount || p.total_price),
    poDate: ist(p.created_at),
    deliverBy: ist(p.expected_delivery_date),
    location: p.warehouse_code || wh.name || "",
    address: wh.address || "",
    buyerName: wh.name || "",
    city: wh.city || "",
    pincode: wh.pincode || "",
    skus: items.length,
    weight: round(items.reduce((a, i) => a + (+i.quantity_ordered || 0) * (+i.weight_per_packet || 0), 0)),
    status: STATUS[p.po_status] || "Unscheduled",
    portalStatus: p.po_status,
    createdAt: p.created_at,
    direct: false,
    items: items.map((i) => [i.product_name.trim(), +i.price_per_unit || 0, unit(i), +i.quantity_ordered || 0]),
  };
  const maps = p.po_grn_mappings || [];
  const grns = maps.filter((m) => m.grn_number).map((m) => ({
    id: m.grn_number,
    poId: po.id,
    buyer: BUYER,
    invoice: m.supplier_bill_number || "",
    grnAmount: round(m.grn_amount),
    invoiceAmount: round(m.supplier_bill_amount || m.grn_amount),
    date: ist(m.created_at),
    createdAt: m.created_at,
    status: "Confirmed",
    portalStatus: m.grn_status,
    paid,
    paymentDate: ist(pay.payment_date),
    paymentRef: pay.payment_number || "",
    location: p.warehouse_code || "",
    buyerGstin: wh.gstin || "",
    buyerName: wh.name || "",
    address: [wh.address, wh.city, wh.pincode].filter(Boolean).join(", "),
    // Per item: ordered vs accepted. Only exact when the PO has one GRN; otherwise the portal's GRN items, if any.
    items: (m.po_grn_items?.length ? m.po_grn_items : maps.length === 1 ? items : []).map((i) => [String(i.product_name || "").trim(), +i.price_per_unit || 0, unit(i), +i.quantity_delivered || +i.quantity_ordered || 0, +(i.grn_quantity ?? i.quantity_delivered) || 0, i.hsn_code || "", +i.gst_rate || +i.igst_rate || 0]),
    expectedQty: maps.length === 1 ? items.reduce((a, i) => a + (+i.quantity_ordered || 0), 0) : undefined,
    acceptedQty: maps.length === 1 ? items.reduce((a, i) => a + (+(i.grn_quantity ?? 0) || 0), 0) : undefined,
  }));
  return { po, grns };
}

// GRN number → { due, creditDays, paidOn, utr } from /vendor-transactions (newest first).
async function readPayments(v, max) {
  const out = new Map();
  for (let off = 0; off < max; off += 50) {
    const q = new URLSearchParams({ page_start_offset: off, page_size: 50, entity_id: v, entity_type: "VENDOR" });
    const list = (await hp(`/public/api/seller_hub/vendor-transactions?${q}`)).response?.entity_transaction_details || [];
    for (const t of list) {
      if (!/GRN/.test(t.transaction_type || t.display_transaction_type || "")) continue;
      const id = t.parent_transaction_number || t.transaction_number;
      const paidOn = ist(t.actual_payment_date) || (t.utr_number ? ist(t.utr_date) : null);
      out.set(id, { due: ist(t.consideration_date) || ist(t.requested_consideration_date), creditDays: t.metadata?.trade_metadata?.credit_period ?? null, paidOn, utr: t.utr_number || "", netAmount: t.transaction_amount ?? null });
    }
    if (list.length < 50) break;
  }
  return out;
}

const running = (globalThis.__hpSyncRunning ||= { on: false });

// First run reads every PO; later runs stop once they reach POs older than `days` that are fully settled.
export async function syncHyperpure({ days = 45, all = false } = {}) {
  if (!hpEmail()) return { skipped: "HYPERPURE_EMAIL not set" };
  if (running.on) return { skipped: "already running" };
  running.on = true;
  const startedAt = new Date().toISOString();
  try {
    const st = (await readIntegration("hyperpure")) || {};
    if (!st.token) await login();
    const v = await vendorId();
    const full = all || !st.lastSync;
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    const pos = [], grns = [];
    for (let page = 1; page < 200; page++) {
      const q = new URLSearchParams({ vendor_id: v, logged_in_vendor_id: v, page_size: PAGE, page_no: page, is_item_required: true, is_payment_details_required: true, is_po_grn_mapping_required: true, is_po_grn_items_required: true });
      const list = (await hp(`/public/api/seller_hub/wms/purchase_order_list?${q}`)).response?.purchase_orders || [];
      for (const p of list) { const r = toHub(p); pos.push(r.po); grns.push(...r.grns); }
      if (list.length < PAGE) break;
      if (!full && list.every((p) => p.created_at < cutoff)) break; // newest first: the rest is older
      if (list.every((p) => String(p.created_at) < DATA_FROM)) break; // nothing before DATA_FROM is read
    }
    // Payment terms per GRN from the portal's payouts ledger: due date (consideration date), credit period, paid date, UTR.
    const pay = await readPayments(v, full ? 2000 : 300);
    for (const g of grns) {
      const t = pay.get(g.id);
      if (!t) continue;
      g.paymentDate = t.due || g.paymentDate;
      g.creditDays = t.creditDays;
      if (t.paidOn) { g.paid = true; g.paidOn = t.paidOn; g.paymentRef = t.utr || g.paymentRef; }
      if (t.netAmount != null) g.netPayable = t.netAmount;
    }
    const { result } = await apply("importApp", { portal: PORTAL, owner: hpEmail(), pos, grns });
    const summary = { pos: pos.length, grns: grns.length, ...result };
    // GRN list for the Gmail page: every GRN in the payouts ledger with its due date, and paid date/UTR once paid. A short run only reads recent rows, so merge with the saved list.
    const prev = (await readIntegration("hyperpure")) || {};
    const amt = new Map(grns.map((g) => [g.id, g.grnAmount]));
    const payments = new Map((prev.lastPayments || []).map((p) => [p.grnId, p]));
    for (const [grnId, t] of pay) payments.set(grnId, { grnId, amount: t.netAmount ?? amt.get(grnId) ?? null, paidOn: t.paidOn, utr: t.utr, due: t.due });
    await writeIntegration("hyperpure", { ...prev, lastSync: startedAt, lastResult: summary, lastPayments: [...payments.values()], lastError: "" });
    if (result.added) console.log(`[hyperpure] ${result.added} new, ${result.updated} updated (${pos.length} POs read)`);
    return summary;
  } catch (e) {
    console.error(`[hyperpure] ${e.message}`);
    await writeIntegration("hyperpure", { ...(await readIntegration("hyperpure")), lastError: e.message, lastErrorAt: new Date().toISOString() }).catch(() => {});
    throw e;
  } finally { running.on = false; }
}

export function startHyperpureScheduler() {
  if (globalThis.__hpSyncTimer || !hpEmail()) return;
  globalThis.__hpSyncTimer = setInterval(() => syncHyperpure().catch(() => {}), hpIntervalMinutes() * 60e3);
  setTimeout(() => syncHyperpure().catch(() => {}), 30_000);
  console.log(`[hyperpure] syncing ${hpEmail()} every ${hpIntervalMinutes()} min`);
}
