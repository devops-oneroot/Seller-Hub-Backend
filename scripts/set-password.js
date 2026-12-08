// Create a login or change its password.
//   node --env-file=.env scripts/set-password.js <email> <password> [name] [admin|member]
import { hashPassword } from "../src/lib/session.js";
import { readLogins, writeLogin } from "../src/lib/storage.js";

const [email, password, name, role] = process.argv.slice(2);
if (!email || !password) { console.log("Usage: node --env-file=.env scripts/set-password.js <email> <password> [name] [admin|member]"); process.exit(1); }
if (password.length < 8) { console.log("Use a password of at least 8 characters."); process.exit(1); }
const e = email.trim().toLowerCase();
const cur = (await readLogins())[e] || {};
await writeLogin(e, { ...cur, name: name || cur.name || e, role: role || cur.role || "member", ...hashPassword(password), updatedAt: new Date().toISOString() });
console.log(`${cur.hash ? "Password changed" : "Login created"} for ${e}`);
process.exit(0);
