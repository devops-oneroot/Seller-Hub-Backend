// Invoice copy for a GRN: the PDF from the email, or the bill uploaded on the Hyperpure portal.
//   GET  /api/invoice/:id          (signed in)  → the file
//   POST /api/invoice/:id/link     (signed in)  → { url } a share link valid for 30 days (for WhatsApp)
//   GET  /api/public/invoice/:tok  (anyone with the link) → the file
import { Router } from "express";
import { createHmac, timingSafeEqual } from "crypto";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { readState } from "../lib/db.js";
import { getAttachment } from "../lib/google.js";
import { hp, vendorId } from "../lib/hyperpure.js";
import { apiUrl } from "../lib/google.js";
import { readIntegration, writeIntegration } from "../lib/storage.js";

const LINK_DAYS = 30;
const sig = (s) => createHmac("sha256", process.env.SESSION_SECRET || "dev").update("invoice:" + s).digest("base64url").slice(0, 32);
const makeLink = (id) => { const body = Buffer.from(JSON.stringify({ id, exp: Date.now() + LINK_DAYS * 864e5 })).toString("base64url"); return `${body}.${sig(body)}`; };
function readLink(tok) {
  const [body, s] = String(tok).split(".");
  if (!body || !s || s.length !== 32 || !timingSafeEqual(Buffer.from(s), Buffer.from(sig(body)))) return null;
  const d = JSON.parse(Buffer.from(body, "base64url").toString()); return d.exp > Date.now() ? d.id : null;
}

const safe = (s) => String(s).replace(/[^\w.-]+/g, "_");
// Finds the invoice file for a GRN → { buffer, type, filename } or null.
async function invoiceFile(id, { original = false } = {}) {
  const g = (await readState()).grns.find((x) => x.id === id);
  if (!g) return null;
  if (!original) { // the hub's own invoice (saved when it was shared), preferred
    const h = await readIntegration(`invoice:${id}`);
    if (h?.pdf) return { buffer: Buffer.from(h.pdf, "base64"), type: "application/pdf", filename: h.filename || `Invoice-${safe(g.invoice || id)}.pdf` };
  }
  if (g.source?.app) { // fresh signed URL from the portal (they expire after a few hours)
    const v = await vendorId();
    const q = new URLSearchParams({ vendor_id: v, logged_in_vendor_id: v, purchase_order_number: g.poId, page_size: 1, page_no: 1, is_po_grn_mapping_required: true });
    const po = (await hp(`/public/api/seller_hub/wms/purchase_order_list?${q}`)).response?.purchase_orders?.[0];
    const url = po?.po_grn_mappings?.find((m) => m.grn_number === id)?.supplier_bill_image;
    if (!url) return null;
    const r = await fetch(url);
    if (!r.ok) return null;
    const type = r.headers.get("content-type") || "application/pdf";
    const ext = /pdf/.test(type) ? "pdf" : /png/.test(type) ? "png" : /jpe?g/.test(type) ? "jpg" : "pdf";
    return { buffer: Buffer.from(await r.arrayBuffer()), type, filename: `Invoice-${safe(g.invoice || id)}.${ext}` };
  }
  const pdfs = (g.source?.attachments || []).filter((a) => /\.pdf$/i.test(a.filename) || a.mimeType === "application/pdf");
  const a = pdfs.find((x) => /inv|bill|tax/i.test(x.filename)) || pdfs.find((x) => !/grn|goods.?receipt/i.test(x.filename)) || pdfs[0];
  if (!a || !g.owner) return null;
  return { buffer: await getAttachment(g.owner, g.source.messageId, a.id), type: "application/pdf", filename: safe(a.filename) };
}
const send = (res, f) => res.type(f.type).set("Content-Disposition", `inline; filename="${f.filename}"`).set("Cache-Control", "private, max-age=300").send(f.buffer);

export const invoiceRoutes = Router();
invoiceRoutes.get("/:id", asyncHandler(async (req, res) => {
  const f = await invoiceFile(req.params.id, { original: req.query.original === "1" });
  if (!f) return res.status(404).json({ error: "No invoice copy found for this GRN" });
  send(res, f);
}));
// Saves the hub invoice PDF made in the browser, so share links open exactly what was sent.
invoiceRoutes.post("/:id/hub", asyncHandler(async (req, res) => {
  if (!(await readState()).grns.some((g) => g.id === req.params.id)) return res.status(404).json({ error: "GRN not found" });
  const pdf = String(req.body?.pdf || "").replace(/^data:application\/pdf;base64,/, "");
  if (!pdf || pdf.length > 12_000_000 || !Buffer.from(pdf.slice(0, 8), "base64").toString().startsWith("%PDF")) return res.status(400).json({ error: "Not a PDF" });
  await writeIntegration(`invoice:${req.params.id}`, { pdf, filename: safe(String(req.body?.filename || "invoice.pdf")), savedAt: new Date().toISOString(), by: req.user?.email || "" });
  res.json({ ok: true });
}));
invoiceRoutes.post("/:id/link", asyncHandler(async (req, res) => {
  if (!(await readState()).grns.some((g) => g.id === req.params.id)) return res.status(404).json({ error: "GRN not found" });
  res.json({ url: `${apiUrl()}/api/public/invoice/${makeLink(req.params.id)}`, days: LINK_DAYS });
}));

export const publicInvoiceRoutes = Router();
publicInvoiceRoutes.get("/:tok", asyncHandler(async (req, res) => {
  let id = null; try { id = readLink(req.params.tok); } catch { /* bad token */ }
  if (!id) return res.status(410).type("text").send("This invoice link has expired or is not valid. Ask ENP Farms for a new one.");
  const f = await invoiceFile(id);
  if (!f) return res.status(404).type("text").send("Invoice copy not available.");
  send(res, f);
}));
