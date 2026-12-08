// Hyperpure seller portal (seller.hyperpure.com) client.
// Login is email-OTP only: we ask Hyperpure to send an OTP to HYPERPURE_EMAIL, read it from that
// (connected) Gmail inbox, and keep the session token in the "integrations" collection.
// Read-only: this module never accepts, changes or submits anything on the portal.
import { getMessage, listAccounts, searchMessageIds } from "./google.js";
import { readIntegration, writeIntegration } from "./storage.js";

const BASE = "https://prodhpadmin.zomans.com";
const HEADERS = { AppType: "web", appsource: "sellerhub", "x-client": "seller", "Content-Type": "application/json", Origin: "https://seller.hyperpure.com", Referer: "https://seller.hyperpure.com/" };
const MAX_LOGINS_PER_DAY = 3;
export const hpEmail = () => String(process.env.HYPERPURE_EMAIL || "").trim().toLowerCase();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, { method = "GET", body, token } = {}) {
  const res = await fetch(BASE + path, { method, headers: { ...HEADERS, ...(token ? { Authorization: token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) { const e = new Error(data?.error?.message || data?.message || `Hyperpure ${res.status}`); e.status = res.status; e.data = data; throw e; }
  return { data, headers: res.headers };
}

// Finds a 4–6 digit OTP in a Hyperpure email that arrived after `since`.
async function readOtp(email, since, timeoutMs = 120_000) {
  const after = Math.floor(since / 1000) - 30;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await wait(6000);
    const ids = await searchMessageIds(email, `after:${after} (hyperpure OR zomato OR otp)`, 10);
    for (const id of ids) {
      const m = await getMessage(email, id);
      if (!/hyperpure|zomato/i.test(m.from + m.subject + m.text)) continue;
      const code = (m.subject + "\n" + m.text).match(/(?:otp|code|password)[^0-9]{0,40}(\d{4,6})\b/i)?.[1] || (m.subject + "\n" + m.text).match(/\b(\d{6})\b/)?.[1];
      if (code) return code;
    }
  }
  throw new Error(`No Hyperpure OTP arrived in ${email} within ${timeoutMs / 1000}s`);
}

// Live check that the saved session still works (one tiny read-only call, cached 2 minutes; never sends an OTP).
const live = (globalThis.__hpLive ||= { at: 0, ok: null, error: "" });
async function checkSession(s) {
  if (!s.token) return { ok: false, error: "Not signed in" };
  if (Date.now() - live.at < 120_000) return live;
  try {
    const q = new URLSearchParams({ vendor_id: s.outletId, logged_in_vendor_id: s.outletId, page_size: 1, page_no: 1 });
    await call(`/public/api/seller_hub/wms/purchase_order_list?${q}`, { token: s.token });
    Object.assign(live, { at: Date.now(), ok: true, error: "" });
  } catch (e) {
    Object.assign(live, { at: Date.now(), ok: false, error: [401, 410].includes(e.status) ? "Session expired: it will sign in again with a new OTP on the next sync" : e.message });
  }
  return live;
}

export async function status() {
  const s = (await readIntegration("hyperpure")) || {};
  const c = await checkSession(s);
  const inbox = (await listAccounts()).find((a) => a.email === hpEmail());
  return { connected: !!c.ok, connectionError: c.error || "", checkedAt: c.at ? new Date(c.at).toISOString() : null, inboxConnected: !!inbox, email: hpEmail(), loggedIn: !!s.token, outletName: s.outletName || "", lastLogin: s.lastLogin || null, lastSync: s.lastSync || null, lastError: s.lastError || "", lastResult: s.lastResult || null };
}

export async function login({ force = false } = {}) {
  const email = hpEmail();
  if (!email) throw new Error("HYPERPURE_EMAIL is not set in backend/.env");
  const s = (await readIntegration("hyperpure")) || {};
  const today = new Date().toISOString().slice(0, 10);
  const tries = s.loginDay === today ? s.loginTries || 0 : 0;
  if (!force && tries >= MAX_LOGINS_PER_DAY) throw new Error(`Stopped after ${MAX_LOGINS_PER_DAY} login attempts today (to avoid flooding ${email} with OTPs). Use "Retry now".`);
  await writeIntegration("hyperpure", { ...s, loginDay: today, loginTries: tries + 1 });

  const since = Date.now();
  await call("/public/api/sellerapp/login/otp", { method: "POST", body: { email } });
  const otp = await readOtp(email, since);
  const { data, headers } = await call("/public/api/sellerapp/validateotp", { method: "POST", body: { email, otp } });
  const r = data?.response || {};
  if (r.is_consent_required) throw new Error("Hyperpure is asking for a consent step. Sign in once on seller.hyperpure.com with this email and accept it.");
  const app = r.app_data || {};
  const token = headers.get("authorization") || (app.JWTToken ? `Bearer ${app.JWTToken}` : "");
  if (!token) throw new Error("Hyperpure login did not return a session token");
  const next = { ...(await readIntegration("hyperpure")), token, outletId: app.outlet_id, outletName: app.outlet_name, lastLogin: new Date().toISOString(), lastError: "", loginTries: 0 };
  await writeIntegration("hyperpure", next);
  Object.assign(live, { at: Date.now(), ok: true, error: "" });
  return next;
}

// GET/POST with the saved session; logs in again once if the session has expired.
export async function hp(path, opts = {}) {
  let s = await readIntegration("hyperpure");
  if (!s?.token) s = await login();
  try { return (await call(path, { ...opts, token: s.token })).data; }
  catch (e) {
    if (![401, 410].includes(e.status)) throw e; // only a real "session expired" triggers a new OTP login
    s = await login();
    return (await call(path, { ...opts, token: s.token })).data;
  }
}
export const vendorId = async () => (await readIntegration("hyperpure"))?.outletId;
