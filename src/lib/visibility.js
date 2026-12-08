// The super admin is hidden from everyone except the super admin: not listed on Manage users,
// not counted, not shown in any user list the API returns.
import { readLogins } from "./storage.js";

export const isSuperAdmin = async (req) => !!req.user && (await readLogins())[req.user.email]?.role === "superadmin";

export async function superEmails() {
  return Object.entries(await readLogins()).filter(([, l]) => l.role === "superadmin").map(([e]) => e);
}

// Returns the state as this user may see it.
export async function visibleState(state, req) {
  if (!state?.users || (await isSuperAdmin(req))) return state;
  const hidden = new Set(await superEmails());
  return { ...state, users: state.users.filter((u) => u.role !== "Super Admin" && !hidden.has(u.email?.toLowerCase())) };
}
