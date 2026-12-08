// Server-only helpers for Google OAuth + the Gmail REST API (no extra dependencies).
// Connected accounts (with their refresh tokens) are kept in the gmailAccounts collection
// (or data/gmail-accounts.json without MongoDB). They are secrets and are never sent to the browser.
import { readAccounts, writeAccounts } from "./storage.js";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.readonly"];

// FRONTEND_URL: where users are sent back after Google sign-in. API_URL: this backend's public address.
export const appUrl = () => (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
export const apiUrl = () => (process.env.API_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/$/, "");
export const redirectUri = () => `${apiUrl()}/api/auth/google/callback`;

export function assertConfigured() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error("Gmail is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env (see README).");
  }
}

// ---------- account store ----------
const readStore = readAccounts;
const writeStore = writeAccounts;
export async function listAccounts() {
  const s = await readStore();
  return Object.values(s).map(({ email, name, connectedAt, connectedBy, lastSync, lastResult, lastError, lastErrorAt }) => ({ email, name, connectedAt, connectedBy, lastSync, lastResult, lastError, lastErrorAt }));
}
export async function saveAccount(acc) {
  const s = await readStore();
  s[acc.email] = { ...s[acc.email], ...acc };
  await writeStore(s);
}
// Single-mailbox setup: connecting an account replaces any other one (already imported data is kept).
export async function setOnlyAccount(acc) {
  const s = await readStore();
  const keep = s[acc.email] || {};
  await writeStore({ [acc.email]: { ...keep, ...acc } });
}
export async function removeAccount(email) {
  const s = await readStore();
  delete s[email];
  await writeStore(s);
}

// ---------- OAuth ----------
export function authUrl(state) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent select_account",
    hd: process.env.GMAIL_DOMAIN || "oneroot.farm", // Google shows only accounts of this domain
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function tokenRequest(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error_description || json.error || "Token request failed");
  return json;
}

export async function exchangeCode(code) {
  const tok = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
  return { email: info.email, name: info.name || info.email, refreshToken: tok.refresh_token, accessToken: tok.access_token, expiresAt: Date.now() + tok.expires_in * 1000 };
}

async function accessTokenFor(email) {
  const s = await readStore();
  const acc = s[email];
  if (!acc) throw new Error(`${email} is not connected`);
  if (acc.accessToken && acc.expiresAt > Date.now() + 60_000) return acc.accessToken;
  if (!acc.refreshToken) throw new Error(`${email} needs to be reconnected`);
  const tok = await tokenRequest({ refresh_token: acc.refreshToken, grant_type: "refresh_token" });
  await saveAccount({ email, accessToken: tok.access_token, expiresAt: Date.now() + tok.expires_in * 1000 });
  return tok.access_token;
}

// ---------- Gmail ----------
async function gmail(email, pathAndQuery) {
  const token = await accessTokenFor(email);
  // Gmail allows a limited number of calls per minute; on "rate limit / quota" answers wait and retry
  // (2s, 4s, 8s ... up to ~1 min) instead of skipping the mail.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${GMAIL}${pathAndQuery}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) return res.json();
    const body = await res.text();
    const limited = res.status === 429 || (res.status === 403 && /rate|quota/i.test(body)) || res.status >= 500;
    if (!limited || attempt >= 6) throw new Error(`Gmail API ${res.status}: ${body.slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * 2 ** attempt)));
  }
}

// Live check that the inbox's Google access still works (reads the mailbox profile; cached 2 minutes).
const liveChecks = (globalThis.__gmailLive ||= new Map());
export async function checkInbox(email) {
  const c = liveChecks.get(email);
  if (c && Date.now() - c.at < 120_000) return c;
  let r;
  try { await gmail(email, "/profile"); r = { at: Date.now(), ok: true, error: "" }; }
  catch (e) { r = { at: Date.now(), ok: false, error: /invalid_grant|401|revoked|expired/i.test(e.message) ? "Google access was removed or expired. Click Reconnect." : e.message.slice(0, 160) }; }
  liveChecks.set(email, r);
  return r;
}

export async function searchMessageIds(email, q, max = 200) {
  const ids = [];
  let pageToken = "";
  do {
    const r = await gmail(email, `/messages?${new URLSearchParams({ q, maxResults: "100", ...(pageToken && { pageToken }) })}`);
    (r.messages || []).forEach((m) => ids.push(m.id));
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids.slice(0, max);
}

const b64 = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const stripHtml = (h) => h.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<\/t[dh]>/gi, " \t ")
  .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#8377;|&#x20b9;/gi, "₹").replace(/[ \t]+/g, " ");

// Returns subject, date, plain text (body + small text/CSV attachments) and attachment list.
export async function getMessage(email, id) {
  const m = await gmail(email, `/messages/${id}?format=full`);
  const headers = Object.fromEntries((m.payload.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  let plain = "", html = "";
  const attachments = [];
  const textAttachments = [];
  const pdfAttachments = [];
  const xlsxAttachments = [];
  const walk = (part) => {
    if (part.filename && part.body?.attachmentId) {
      attachments.push({ id: part.body.attachmentId, filename: part.filename, mimeType: part.mimeType, size: part.body.size });
      if (/\.(csv|txt)$/i.test(part.filename) && part.body.size < 500_000) textAttachments.push(part.body.attachmentId);
      if (/\.xlsx$/i.test(part.filename) && part.body.size < 3_000_000) xlsxAttachments.push(part.body.attachmentId);
      if ((/\.pdf$/i.test(part.filename) || part.mimeType === "application/pdf") && part.body.size < 8_000_000) pdfAttachments.push(part.body.attachmentId);
    } else if (part.mimeType === "text/plain" && part.body?.data) plain += b64(part.body.data).toString("utf8") + "\n";
    else if (part.mimeType === "text/html" && part.body?.data) html += b64(part.body.data).toString("utf8") + "\n";
    (part.parts || []).forEach(walk);
  };
  walk(m.payload);
  let text = plain || stripHtml(html);
  for (const aid of textAttachments) {
    const a = await gmail(email, `/messages/${id}/attachments/${aid}`);
    text += "\n" + b64(a.data).toString("utf8");
  }
  // Read the PO/GRN PDFs themselves: that is where the buyer's name, address and GSTIN are.
  let docText = "";
  // Excel attachments (Ninjacart GRNs, More payment breakups): one tab-separated line per row, after a "## sheet" line.
  for (const aid of xlsxAttachments) {
    try { docText += "\n" + (await xlsxToText(await getAttachment(email, id, aid))); } catch { /* unreadable workbook: skip */ }
  }
  for (const aid of pdfAttachments) {
    try { docText += "\n" + (await pdfToText(await getAttachment(email, id, aid))); } catch { /* scanned/encrypted PDF: skip */ }
  }
  return { id, threadId: m.threadId, subject: headers.subject || "", from: headers.from || "", date: new Date(+m.internalDate).toISOString().slice(0, 10), time: new Date(+m.internalDate).toISOString(), text: text + docText, docText, attachments };
}

async function xlsxToText(buf) {
  const { default: ExcelJS } = await import("exceljs");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const cell = (v) => (v && typeof v === "object" ? (v instanceof Date ? v.toISOString().slice(0, 10) : v.result ?? v.text ?? v.richText?.map((r) => r.text).join("") ?? "") : v ?? "");
  const out = [];
  wb.eachSheet((ws) => { out.push(`## ${ws.name}`); ws.eachRow((row) => out.push(row.values.slice(1).map((v) => String(cell(v)).replace(/[\t\n]+/g, " ").trim()).join("\t"))); });
  return out.join("\n");
}

async function pdfToText(buf) {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // Bank payment advices (HDFC) are password-protected: retry with HDFC_ADVICE_PASSWORD from .env.
  let pdf;
  try { pdf = await getDocumentProxy(new Uint8Array(buf)); }
  catch (e) {
    if (!/password/i.test(e?.name + e?.message) || !process.env.HDFC_ADVICE_PASSWORD) throw e;
    pdf = await getDocumentProxy(new Uint8Array(buf), { password: process.env.HDFC_ADVICE_PASSWORD });
  }
  const { text } = await extractText(pdf, { mergePages: false });
  return (Array.isArray(text) ? text : [text]).join("\n");
}

export async function getAttachment(email, messageId, attachmentId) {
  const a = await gmail(email, `/messages/${messageId}/attachments/${attachmentId}`);
  return b64(a.data);
}

// Subject, sender, date and attachment names only (no bodies): cheap enough for scanning many messages.
export async function getHeaders(email, id) {
  const m = await gmail(email, `/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`);
  const h = Object.fromEntries((m.payload?.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
  return { id, subject: h.subject || "", from: h.from || "", date: new Date(+m.internalDate).toISOString().slice(0, 10), time: new Date(+m.internalDate).toISOString(), snippet: m.snippet || "" };
}
