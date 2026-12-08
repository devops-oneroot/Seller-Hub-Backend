// /api/state: read and change the hub's data (POs, GRNs, users, outlets).
import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import fs from "node:fs/promises";
import path from "node:path";
import { apply, getVersion, readState, restoreRecords } from "../lib/db.js";
import { requireAdmin } from "../lib/session.js";
import { visibleState } from "../lib/visibility.js";

// User accounts are managed only through /api/session/users (which checks roles).
const USER_ACTIONS = new Set(["addUser", "removeUser", "removeUserByEmail", "setUserRole", "updateUser", "reset"]);

const router = Router();

router.get("/", asyncHandler(async (req, res) => {
  // The page polls with ?since=<version>; when nothing changed it gets a tiny answer instead of all the data.
  if (req.query.since && +req.query.since === getVersion()) return res.json({ unchanged: true, version: getVersion() });
  res.json({ state: await visibleState(await readState(), req), version: getVersion() });
}));

// Body: { type, payload }. type is one of the actions in lib/reducer.js.
router.post("/", asyncHandler(async (req, res) => {
  const { type, payload } = req.body || {};
  if (USER_ACTIONS.has(type)) return res.status(403).json({ error: "Manage users from the Manage users page" });
  try {
    const { state, result } = await apply(type, payload);
    res.json({ state: await visibleState(state, req), result, version: getVersion() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// Puts back the records deleted on 7 Dec 2026 (before the 1 Oct cutoff) from backend/data/removed-before-2026-10-01.json.
router.post("/restore-before-cutoff", requireAdmin, asyncHandler(async (req, res) => {
  const file = path.join(process.cwd(), "data", "removed-before-2026-10-01.json");
  res.json(await restoreRecords(JSON.parse(await fs.readFile(file, "utf8"))));
}));

export default router;
