// Reads every connected Gmail account on a timer and writes the POs/GRNs it finds into data/hub.json.
// Nobody has to click anything: started from instrumentation.js when the server boots.
import { getMessage, listAccounts, saveAccount, searchMessageIds } from "./google.js";
import { DEFAULT_QUERY, parseEmail } from "./parse.js";
import { apply, DATA_FROM } from "./db.js";

const FIRST_SYNC_DAYS = () => +process.env.GMAIL_FIRST_SYNC_DAYS || 90;
export const intervalMinutes = () => Math.max(1, +process.env.GMAIL_SYNC_MINUTES || 5);
// Shared across module copies (instrumentation and API routes are bundled separately).
const running = (globalThis.__gmailSyncRunning ||= new Set());

// Syncs one account. First run looks back FIRST_SYNC_DAYS; later runs only read mail since the last sync.
export async function syncAccount(email, { days } = {}) {
  if (running.has(email)) return { skipped: true };
  running.add(email);
  const startedAt = new Date();
  try {
    const acc = (await listAccounts()).find((a) => a.email === email);
    if (!acc) throw new Error(`${email} is not connected`);
    // 10 minutes of overlap so a mail that arrived mid-sync is never missed (re-reading is harmless).
    const since = !days && acc.lastSync ? `after:${Math.floor(new Date(acc.lastSync).getTime() / 1000) - 600}` : `newer_than:${days || FIRST_SYNC_DAYS()}d`;
    // PO/GRN mails from before DATA_FROM are never read (payment emails are read separately by mailpay.js, any date).
    const floor = `after:${DATA_FROM.replace(/-/g, "/")}`;
    const ids = await searchMessageIds(email, `${process.env.GMAIL_QUERY || DEFAULT_QUERY} ${since} ${floor}`, +process.env.GMAIL_MAX_MESSAGES || 2000);

    const pos = new Map(), grns = new Map();
    let scanned = 0;
    for (let i = 0; i < ids.length; i += 4) {
      const msgs = await Promise.all(ids.slice(i, i + 4).map((id) => getMessage(email, id).catch(() => null)));
      for (const msg of msgs.filter(Boolean)) {
        scanned++;
        const r = parseEmail(msg);
        for (const p of r.pos) pos.set(p.id, mergeNewer(pos.get(p.id), p));
        for (const g of r.grns) grns.set(g.id, mergeNewer(grns.get(g.id), g));
      }
    }
    // POs first so GRNs can link to them.
    const { result } = await apply("importMail", { email, pos: [...pos.values()], grns: [...grns.values()] });
    const summary = { scanned, pos: pos.size, grns: grns.size, ...result };
    await saveAccount({ email, lastSync: startedAt.toISOString(), lastResult: summary, lastError: null });
    if (result.added) console.log(`[gmail-sync] ${email}: ${result.added} new, ${result.updated} updated (${scanned} mails)`);
    return summary;
  } catch (e) {
    console.error(`[gmail-sync] ${email}: ${e.message}`);
    await saveAccount({ email, lastError: e.message, lastErrorAt: new Date().toISOString() }).catch(() => {});
    throw e;
  } finally {
    running.delete(email);
  }
}

export async function syncAll() {
  for (const a of await listAccounts()) await syncAccount(a.email).catch(() => {});
}

export function startScheduler() {
  if (globalThis.__gmailSyncTimer) return; // once per server process (survives dev hot reloads)
  if (!process.env.GOOGLE_CLIENT_ID) { console.log("[gmail-sync] not started: GOOGLE_CLIENT_ID is not set"); return; }
  const every = intervalMinutes() * 60_000;
  globalThis.__gmailSyncTimer = setInterval(() => syncAll().catch(() => {}), every);
  setTimeout(() => syncAll().catch(() => {}), 10_000); // shortly after boot
  console.log(`[gmail-sync] checking connected Gmail accounts every ${intervalMinutes()} min`);
}

function mergeNewer(a, b) {
  if (!a) return b;
  const [older, newer] = a.source.emailDate <= b.source.emailDate ? [a, b] : [b, a];
  const out = { ...older };
  for (const [k, v] of Object.entries(newer)) if (v && !(Array.isArray(v) && !v.length)) out[k] = v;
  out.paid = a.paid || b.paid;
  return out;
}
