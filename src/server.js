// Entry point: connects storage, starts the Express server and the automatic Gmail sync.
import app from "./app.js";
import { appUrl } from "./lib/google.js";
import { startScheduler } from "./lib/autosync.js";
import { startHyperpureScheduler } from "./lib/hpsync.js";
import { startJupiterKartScheduler } from "./lib/jkportal.js";
import { startMailPayScheduler } from "./lib/mailpay.js";
import { checkStorage } from "./lib/storage.js";
import { ensureAdmin } from "./lib/session.js";

const PORT = +process.env.PORT || 4000;

try {
  const s = await checkStorage();
  await ensureAdmin();
  if (!process.env.SESSION_SECRET) console.warn("[auth] SESSION_SECRET is not set in .env: everyone is signed out when the server restarts");
  console.log(s.type === "mongodb" ? `[storage] using MongoDB database "${s.database}"` : `[storage] using JSON files in ${s.dir}`);
} catch (e) {
  console.error(`[storage] cannot connect to MongoDB: ${e.message}`);
  console.error("Check MONGODB_URI in backend/.env and that this computer's IP is allowed in Atlas → Network Access.");
  process.exit(1);
}

app.listen(PORT, () => {
  console.log(`Seller Hub backend (Express) on http://localhost:${PORT}  ·  frontend: ${appUrl()}`);
  startScheduler();
  startHyperpureScheduler();
  startJupiterKartScheduler();
  startMailPayScheduler();
});
