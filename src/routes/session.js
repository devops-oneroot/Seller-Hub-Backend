// /api/session: sign in, sign out, who am I.
import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { COOKIE, checkLogin, cookieOptions, currentUser, hashPassword, makeToken, requireLogin } from "../lib/session.js";
import { logLoginEvent, readAudit, readLoginEvents, readLogins, writeLogin } from "../lib/storage.js";
import { apply, readState } from "../lib/db.js";
import { superEmails, visibleState } from "../lib/visibility.js";

const router = Router();
// Records who signed in/out, when, from which IP and browser (loginEvents collection).
const log = (req, type, email) => logLoginEvent({ type, email: String(email || "").trim().toLowerCase(), ip: req.ip, userAgent: req.get("user-agent") || "" }).catch((e) => console.error("[auth] could not record login event:", e.message));
const tries = new Map(); // simple brute-force guard: per IP, 10 failed attempts per 15 minutes

router.post("/login", asyncHandler(async (req, res) => {
  const ip = req.ip;
  const t = tries.get(ip);
  if (t && t.n >= 10 && Date.now() - t.at < 15 * 60e3) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  const user = await checkLogin(req.body?.email, req.body?.password);
  if (!user) {
    log(req, "failed", req.body?.email);
    tries.set(ip, { n: (t && Date.now() - t.at < 15 * 60e3 ? t.n : 0) + 1, at: Date.now() });
    return res.status(401).json({ error: "Incorrect email or password" });
  }
  tries.delete(ip);
  log(req, "login", user.email);
  res.cookie(COOKIE, makeToken(user), cookieOptions);
  res.json({ user });
}));

router.post("/logout", (req, res) => { const u = currentUser(req); if (u) log(req, "logout", u.email); res.clearCookie(COOKIE, { path: "/" }); res.json({ ok: true }); });

router.get("/me", asyncHandler(async (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: "Please sign in" });
  const login = (await readLogins())[u.email];
  if (!login) return res.status(401).json({ error: "Please sign in" });
  res.json({ user: { email: u.email, name: login.name || u.name, role: login.role || "member" } });
}));
// ---------- user logins (admins only) ----------
// Roles: superadmin (the main account, cannot be removed) > admin > member. Read fresh from the database.
const ADMIN_ROLES = ["superadmin", "admin"];
const adminOnly = [requireLogin, asyncHandler(async (req, res, next) => {
  const role = (await readLogins())[req.user.email]?.role;
  if (!ADMIN_ROLES.includes(role)) return res.status(403).json({ error: "Only an admin can manage users" });
  req.user.role = role;
  next();
})];
// Only a super admin may touch a super admin's login.
const guardSuper = async (req, email) => (await readLogins())[email]?.role === "superadmin" && req.user.role !== "superadmin";
const clean = (b) => ({ email: String(b?.email || "").trim().toLowerCase(), password: String(b?.password || ""), name: String(b?.name || "").trim() });
const checkPassword = (p) => (p.length < 8 ? "Password must be at least 8 characters" : null);

// Which users already have a login (so the page can show "Set password" vs "No login").
router.get("/users", ...adminOnly, asyncHandler(async (req, res) => {
  const supers = req.user.role === "superadmin" ? [] : await superEmails();
  res.json({ emails: Object.keys(await readLogins()).filter((e) => !supers.includes(e)) });
}));

// Any signed-in user can change their own password (current password required).
router.post("/password", requireLogin, asyncHandler(async (req, res) => {
  const password = String(req.body?.password || "");
  if (!(await checkLogin(req.user.email, req.body?.current))) return res.status(400).json({ error: "Current password is incorrect" });
  const bad = checkPassword(password); if (bad) return res.status(400).json({ error: bad });
  const cur = (await readLogins())[req.user.email];
  await writeLogin(req.user.email, { ...cur, ...hashPassword(password), updatedAt: new Date().toISOString() });
  log(req, "password-changed", req.user.email);
  res.json({ ok: true });
}));

// Login history (latest first).
// Login history and audit log: super admin only.
const superOnly = [...adminOnly, (req, res, next) => (req.user.role === "superadmin" ? next() : res.status(403).json({ error: "Only the super admin can see this" }))];
router.get("/events", ...superOnly, asyncHandler(async (req, res) => res.json({ events: await readLoginEvents(+req.query.limit || 200) })));
router.get("/audit", ...superOnly, asyncHandler(async (req, res) => res.json({ entries: await readAudit(+req.query.limit || 300) })));

// Add a user with a login.
router.post("/users", ...adminOnly, asyncHandler(async (req, res) => {
  const { email, password, name } = clean(req.body);
  const role = String(req.body?.role || "Viewer");
  if (!name) return res.status(400).json({ error: "Name is required" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Enter a valid email" });
  const bad = checkPassword(password); if (bad) return res.status(400).json({ error: bad });
  if ((await readLogins())[email]) return res.status(409).json({ error: "This email cannot be used" });
  await writeLogin(email, { name, role: role === "Admin" ? "admin" : "member", ...hashPassword(password), createdAt: new Date().toISOString() });
  const { state } = await apply("addUser", { user: { name, phone: String(req.body?.phone || ""), email, role } });
  res.json({ state: await visibleState(state, req) });
}));

// Set / reset a user's password (creates their login if they had none).
router.post("/users/password", ...adminOnly, asyncHandler(async (req, res) => {
  const { email, password } = clean(req.body);
  const bad = checkPassword(password); if (bad) return res.status(400).json({ error: bad });
  if (await guardSuper(req, email)) return res.status(404).json({ error: "User not found" });
  const cur = (await readLogins())[email] || {};
  const u = (await readState()).users?.find((x) => x.email?.toLowerCase() === email);
  await writeLogin(email, { ...cur, name: cur.name || u?.name || email, role: cur.role || (u?.role === "Admin" ? "admin" : "member"), ...hashPassword(password), updatedAt: new Date().toISOString() });
  res.json({ ok: true });
}));

// Edit a user's name, phone and role (email is their sign-in and stays the same). Optional new password.
router.put("/users", ...adminOnly, asyncHandler(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const logins = await readLogins();
  const login = logins[email];
  const isSuper = login?.role === "superadmin";
  if (isSuper && req.user.role !== "superadmin") return res.status(404).json({ error: "User not found" });
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Name is required" });
  let role = String(req.body?.role || "Viewer");
  if (role === "Super Admin" || isSuper) role = isSuper ? "Super Admin" : "Admin"; // the super admin role cannot be given or taken away here
  const changes = { name, phone: String(req.body?.phone || ""), role };
  const password = String(req.body?.password || "");
  if (password) { const bad = checkPassword(password); if (bad) return res.status(400).json({ error: bad }); }
  if (login || password) {
    await writeLogin(email, { ...login, name, role: isSuper ? "superadmin" : role === "Admin" ? "admin" : "member", ...(password ? hashPassword(password) : {}), updatedAt: new Date().toISOString() });
  }
  // Email change: move the login to the new address.
  const newEmail = String(req.body?.newEmail || email).trim().toLowerCase();
  if (newEmail !== email) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(newEmail)) return res.status(400).json({ error: "Enter a valid email" });
    const current = await readState();
    if ((await readLogins())[newEmail] || current.users.some((u) => u.email?.toLowerCase() === newEmail)) return res.status(409).json({ error: "This email cannot be used" });
    const moved = (await readLogins())[email];
    if (moved) { await writeLogin(newEmail, moved); await writeLogin(email, null); }
    changes.email = newEmail;
    if (req.user.email === email) res.cookie(COOKIE, makeToken({ ...req.user, email: newEmail, name }), cookieOptions); // stay signed in
  }
  const { state } = await apply("updateUser", { email, changes });
  res.json({ state: await visibleState(state, req) });
}));

// Remove a user and their login.
router.delete("/users", ...adminOnly, asyncHandler(async (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  if (email === req.user.email) return res.status(400).json({ error: "You cannot remove yourself" });
  if ((await readLogins())[email]?.role === "superadmin") return res.status(404).json({ error: "User not found" });
  if (email) await writeLogin(email, null);
  let index = -1;
  if (!email) { const seen = (await visibleState(await readState(), req)).users[+req.query.index]; index = seen ? (await readState()).users.indexOf((await readState()).users.find((u) => u.name === seen.name && !u.email)) : -1; }
  const { state } = await apply("removeUserByEmail", { email, index });
  res.json({ state: await visibleState(state, req) });
}));

export default router;
