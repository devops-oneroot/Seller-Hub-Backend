// Where the hub's data lives. MongoDB when MONGODB_URI is set (collections below), otherwise JSON files in data/.
//
// MongoDB collections:
//   settings       { _id: "hub", outletId, outlets, user, users, locations, catalogue }
//   pos            one document per purchase order  (_id = PO number)
//   grns           one document per GRN             (_id = GRN number)
//   poItems        { _id: PO number,  items: [[name, price, unit, qty]] }
//   grnItems       { _id: GRN number, items: [[name, price, unit, invoicedQty, receivedQty]] }
//   gmailAccounts  { _id: email, ...tokens and sync status }   ← secrets: never send to the browser
import { promises as fs } from "fs";
import path from "path";
import { MongoClient } from "mongodb";

const DATA_DIR = () => process.env.DATA_DIR || path.join(process.cwd(), "data");
const SETTINGS_KEYS = ["outletId", "outlets", "user", "users", "locations", "catalogue", "vendors", "orders", "commissions"];
const G = (globalThis.__hubStorage ||= { db: null, connecting: null });

export const usingMongo = () => !!process.env.MONGODB_URI;

async function mongo() {
  if (G.db) return G.db;
  if (!G.connecting) {
    G.connecting = (async () => {
      const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
      await client.connect();
      const db = client.db(process.env.MONGODB_DB || undefined); // database name from the URI (e.g. /test) unless MONGODB_DB is set
      await db.collection("pos").createIndex({ deliverBy: -1 });
      await db.collection("grns").createIndex({ date: -1 });
      await db.collection("grns").createIndex({ poId: 1 });
      G.db = db;
      console.log(`[storage] MongoDB connected (database "${db.databaseName}")`);
      await migrateFilesOnce(db);
      return db;
    })().catch((e) => { G.connecting = null; throw e; });
  }
  return G.connecting;
}

const strip = ({ _id, ...rest }) => rest;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- hub state ----------
export async function loadState(seed) {
  if (!usingMongo()) {
    try { return JSON.parse(await fs.readFile(path.join(DATA_DIR(), "hub.json"), "utf8")); } catch { return seed(); }
  }
  const db = await mongo();
  const [settings, pos, grns, poItems, grnItems] = await Promise.all([
    db.collection("settings").findOne({ _id: "hub" }),
    db.collection("pos").find().toArray(),
    db.collection("grns").find().toArray(),
    db.collection("poItems").find().toArray(),
    db.collection("grnItems").find().toArray(),
  ]);
  const base = settings ? strip(settings) : Object.fromEntries(SETTINGS_KEYS.map((k) => [k, seed()[k]]));
  const byOrder = (a, b) => (a._order ?? 0) - (b._order ?? 0);
  return {
    ...base,
    pos: pos.sort(byOrder).map(({ _order, ...p }) => strip(p)),
    grns: grns.sort(byOrder).map(({ _order, ...g }) => strip(g)),
    poItems: Object.fromEntries(poItems.map((d) => [d._id, d.items])),
    grnItems: Object.fromEntries(grnItems.map((d) => [d._id, d.items])),
  };
}

// Writes only what changed between `before` and `after`.
export async function saveState(after, before) {
  if (!usingMongo()) {
    const file = path.join(DATA_DIR(), "hub.json");
    await fs.mkdir(DATA_DIR(), { recursive: true });
    await fs.writeFile(file + ".tmp", JSON.stringify(after));
    await fs.rename(file + ".tmp", file);
    return;
  }
  const db = await mongo();
  const settings = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, after[k]]));
  if (!before || !same(settings, Object.fromEntries(SETTINGS_KEYS.map((k) => [k, before[k]])))) {
    await db.collection("settings").replaceOne({ _id: "hub" }, settings, { upsert: true });
  }
  await syncList(db.collection("pos"), after.pos, before?.pos || []);
  await syncList(db.collection("grns"), after.grns, before?.grns || []);
  await syncMap(db.collection("poItems"), after.poItems, before?.poItems || {});
  await syncMap(db.collection("grnItems"), after.grnItems, before?.grnItems || {});
}

// Records keep their list position in _order (newest first in the UI).
async function syncList(col, after, before) {
  const prev = new Map(before.map((r, i) => [r.id, { r, i }]));
  const ops = [];
  after.forEach((r, i) => {
    const p = prev.get(r.id);
    if (!p || p.i !== i || !same(p.r, r)) ops.push({ replaceOne: { filter: { _id: r.id }, replacement: { ...r, _order: i }, upsert: true } });
    prev.delete(r.id);
  });
  for (const id of prev.keys()) ops.push({ deleteOne: { filter: { _id: id } } });
  for (let i = 0; i < ops.length; i += 1000) await col.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
}
async function syncMap(col, after, before) {
  const ops = [];
  for (const [id, items] of Object.entries(after)) if (!same(before[id], items)) ops.push({ replaceOne: { filter: { _id: id }, replacement: { items }, upsert: true } });
  for (const id of Object.keys(before)) if (!(id in after)) ops.push({ deleteOne: { filter: { _id: id } } });
  for (let i = 0; i < ops.length; i += 1000) await col.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
}

// ---------- Gmail accounts ----------
export async function readAccounts() {
  if (!usingMongo()) {
    try { return JSON.parse(await fs.readFile(path.join(DATA_DIR(), "gmail-accounts.json"), "utf8")); } catch { return {}; }
  }
  const docs = await (await mongo()).collection("gmailAccounts").find().toArray();
  return Object.fromEntries(docs.map((d) => [d._id, strip(d)]));
}
export async function writeAccounts(all) {
  if (!usingMongo()) {
    await fs.mkdir(DATA_DIR(), { recursive: true });
    await fs.writeFile(path.join(DATA_DIR(), "gmail-accounts.json"), JSON.stringify(all, null, 2));
    return;
  }
  const col = (await mongo()).collection("gmailAccounts");
  for (const [email, acc] of Object.entries(all)) await col.replaceOne({ _id: email }, acc, { upsert: true });
  await col.deleteMany({ _id: { $nin: Object.keys(all) } });
}

// ---------- one-time move from data/*.json into an empty MongoDB ----------
async function migrateFilesOnce(db) {
  const empty = !(await db.collection("settings").findOne({ _id: "hub" })) && !(await db.collection("pos").estimatedDocumentCount());
  if (empty) {
    try {
      const hub = JSON.parse(await fs.readFile(path.join(DATA_DIR(), "hub.json"), "utf8"));
      G.db = db;
      await saveState(hub, null);
      console.log(`[storage] imported data/hub.json into MongoDB (${hub.pos.length} POs, ${hub.grns.length} GRNs)`);
    } catch { /* no local data to move */ }
  }
  if (!(await db.collection("gmailAccounts").estimatedDocumentCount())) {
    try {
      const accs = JSON.parse(await fs.readFile(path.join(DATA_DIR(), "gmail-accounts.json"), "utf8"));
      for (const [email, acc] of Object.entries(accs)) await db.collection("gmailAccounts").replaceOne({ _id: email }, acc, { upsert: true });
      if (Object.keys(accs).length) console.log(`[storage] imported Gmail connection(s) into MongoDB: ${Object.keys(accs).join(", ")}`);
    } catch { /* none */ }
  }
}

export async function checkStorage() {
  if (!usingMongo()) return { type: "files", dir: DATA_DIR() };
  const db = await mongo();
  return { type: "mongodb", database: db.databaseName };
}

// ---------- app logins (email → { name, hash, salt, role }) ----------
// Logins are read on almost every request (role checks), so they are cached for 30 s and on every write.
export async function readLogins() {
  if (G.logins && Date.now() - G.loginsAt < 30_000) return structuredClone(G.logins);
  G.logins = await readLoginsFromStore();
  G.loginsAt = Date.now();
  return structuredClone(G.logins);
}
async function readLoginsFromStore() {
  if (!usingMongo()) {
    try { return JSON.parse(await fs.readFile(path.join(DATA_DIR(), "logins.json"), "utf8")); } catch { return {}; }
  }
  const docs = await (await mongo()).collection("logins").find().toArray();
  return Object.fromEntries(docs.map((d) => [d._id, strip(d)]));
}
export async function writeLogin(email, login) {
  G.logins = null;
  if (!usingMongo()) {
    const all = await readLogins();
    if (login) all[email] = login; else delete all[email];
    await fs.mkdir(DATA_DIR(), { recursive: true });
    await fs.writeFile(path.join(DATA_DIR(), "logins.json"), JSON.stringify(all, null, 2));
    return;
  }
  const col = (await mongo()).collection("logins");
  if (login) await col.replaceOne({ _id: email }, login, { upsert: true }); else await col.deleteOne({ _id: email });
}

// ---------- login history: every sign-in, failed attempt and sign-out ----------
export async function logLoginEvent(ev) {
  const doc = { ...ev, at: new Date() };
  if (!usingMongo()) {
    await fs.mkdir(DATA_DIR(), { recursive: true });
    await fs.appendFile(path.join(DATA_DIR(), "login-events.jsonl"), JSON.stringify(doc) + "\n");
    return;
  }
  const col = (await mongo()).collection("loginEvents");
  await col.insertOne(doc);
}
export async function readLoginEvents(limit = 200) {
  if (!usingMongo()) {
    try { return (await fs.readFile(path.join(DATA_DIR(), "login-events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l)).reverse().slice(0, limit); } catch { return []; }
  }
  return (await mongo()).collection("loginEvents").find({}, { projection: { _id: 0 } }).sort({ at: -1 }).limit(limit).toArray();
}

// ---------- audit log: every change made by a signed-in user ----------
export async function logAudit(entry) {
  const doc = { ...entry, at: new Date() };
  if (!usingMongo()) {
    await fs.mkdir(DATA_DIR(), { recursive: true });
    await fs.appendFile(path.join(DATA_DIR(), "audit-log.jsonl"), JSON.stringify(doc) + "\n");
    return;
  }
  await (await mongo()).collection("auditLog").insertOne(doc);
}
export async function readAudit(limit = 300) {
  if (!usingMongo()) {
    try { return (await fs.readFile(path.join(DATA_DIR(), "audit-log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l)).reverse().slice(0, limit); } catch { return []; }
  }
  return (await mongo()).collection("auditLog").find({}, { projection: { _id: 0 } }).sort({ at: -1 }).limit(limit).toArray();
}

// Small key/value documents for integrations (e.g. the Hyperpure session), collection "integrations".
export async function readIntegration(id) {
  if (!usingMongo()) { try { return JSON.parse(await fs.readFile(path.join(DATA_DIR(), `${id}.json`), "utf8")); } catch { return null; } }
  const d = await (await mongo()).collection("integrations").findOne({ _id: id });
  if (!d) return null; const { _id, ...rest } = d; return rest;
}
export async function writeIntegration(id, doc) {
  if (!usingMongo()) { await fs.mkdir(DATA_DIR(), { recursive: true }); return fs.writeFile(path.join(DATA_DIR(), `${id}.json`), JSON.stringify(doc)); }
  await (await mongo()).collection("integrations").replaceOne({ _id: id }, doc, { upsert: true });
}
