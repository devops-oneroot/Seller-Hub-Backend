// App login: passwords hashed with scrypt, sessions in a signed httpOnly cookie (no extra dependencies).
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "crypto";
import { readLogins, writeLogin } from "./storage.js";
import { apply, readState } from "./db.js";

export const COOKIE = "hub_session";
const DAYS = 7;
const secret = () => {
  if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = randomBytes(32).toString("hex"); // dev fallback: logins reset on restart
  return process.env.SESSION_SECRET;
};
const sign = (data) => createHmac("sha256", secret()).update(data).digest("base64url");

export const hashPassword = (password, salt = randomBytes(16).toString("hex")) => ({ salt, hash: scryptSync(password, salt, 64).toString("hex") });

export async function checkLogin(email, password) {
  const e = String(email || "").trim().toLowerCase();
  const login = (await readLogins())[e];
  if (!login) return null;
  const { hash } = hashPassword(String(password || ""), login.salt);
  if (!timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(login.hash, "hex"))) return null;
  return { email: e, name: login.name || e, role: login.role || "member" };
}

export function makeToken(user) {
  const data = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + DAYS * 864e5 })).toString("base64url");
  return `${data}.${sign(data)}`;
}
export function readToken(token) {
  const [data, sig] = String(token || "").split(".");
  if (!data || !sig) return null;
  const good = sign(data);
  if (good.length !== sig.length || !timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  const u = JSON.parse(Buffer.from(data, "base64url").toString());
  return u.exp > Date.now() ? u : null;
}
export const cookieOptions = { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: DAYS * 864e5, path: "/" };

const cookieValue = (req, name) => (req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.[1];
export const currentUser = (req) => readToken(cookieValue(req, COOKIE));

// Express middleware: only signed-in users reach the data APIs.
export function requireLogin(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: "Please sign in" });
  req.user = u;
  next();
}

// First start: create the super admin login from ADMIN_EMAIL / ADMIN_PASSWORD in .env (only while there is none).
export async function ensureAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return;
  const all = await readLogins();
  const name = process.env.ADMIN_NAME || "Admin";
  if (Object.values(all).some((l) => l.role === "superadmin")) return; // already set up (its email may have been changed in the app)
  // ADMIN_EMAIL is the super admin: listed on Manage users, cannot be removed.
  const listed = (await readState()).users.find((u) => u.email?.toLowerCase() === email);
  if (!listed) await apply("addUser", { user: { name, phone: "", email, role: "Super Admin" } });
  else if (listed.role !== "Super Admin") await apply("setUserRole", { email, role: "Super Admin" });
  if (all[email]) {
    if (all[email].role !== "superadmin") await writeLogin(email, { ...all[email], role: "superadmin" });
    return;
  }
  await writeLogin(email, { name: process.env.ADMIN_NAME || "Admin", role: "superadmin", ...hashPassword(password), createdAt: new Date().toISOString() });
  console.log(`[auth] created admin login ${email}`);
}

// Express middleware: Admins and the Super Admin only (role read fresh from the database).
export async function requireAdmin(req, res, next) {
  try {
    const role = (await readLogins())[req.user?.email]?.role;
    if (!["admin", "superadmin"].includes(role)) return res.status(403).json({ error: "Only an admin can do this" });
    next();
  } catch (e) { next(e); }
}

// Which Gmail inboxes may be connected: any address on GMAIL_DOMAIN (default oneroot.farm).
export const gmailDomain = () => (process.env.GMAIL_DOMAIN || "oneroot.farm").trim().toLowerCase().replace(/^@/, "");
export const gmailAllowed = (email) => String(email || "").toLowerCase().endsWith("@" + gmailDomain());
