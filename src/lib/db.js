// The hub's single source of truth (MongoDB, or data/hub.json without MONGODB_URI — see storage.js).
// Changes are queued so the background sync and user clicks never overwrite each other.
import { ACTIONS, seedState } from "./reducer.js";
import { loadState, saveState } from "./storage.js";

// Shared across module copies so background sync and API routes queue behind each other.
const G = (globalThis.__hubDb ||= { queue: Promise.resolve(), version: Date.now() });

// The backend is the only writer, so the state is loaded from the database once and kept in memory;
// every change goes through apply() below, which updates the cache and the database together.
export async function readState() {
  if (!G.cache) G.cache = loadState(seedState).catch((e) => { G.cache = null; throw e; });
  return structuredClone(await G.cache);
}
const cached = async () => (G.cache ? G.cache : readState().then(() => G.cache));
export const getVersion = () => G.version;

// Records dated before DATA_FROM (default 1 Oct 2026) are not read in (Gmail and the Hyperpure portal skip them) and are
// removed after each payment check by the reducer's pruneOld, except GRNs paid on or after DATA_FROM.
export const DATA_FROM = process.env.DATA_FROM || "2026-10-01";

// Puts back records saved in a backup ({ pos, grns, poItems, grnItems }); ids already in the hub are left alone.
export function restoreRecords(backup) {
  const run = async () => {
    const before = await cached();
    const s = structuredClone(before);
    const have = new Set([...s.pos, ...s.grns].map((x) => x.id));
    const pos = (backup.pos || []).filter((x) => !have.has(x.id)), grns = (backup.grns || []).filter((x) => !have.has(x.id));
    s.pos = [...s.pos, ...pos]; s.grns = [...s.grns, ...grns];
    s.poItems = { ...(s.poItems || {}) }; s.grnItems = { ...(s.grnItems || {}) };
    for (const p of pos) if (backup.poItems?.[p.id]) s.poItems[p.id] = backup.poItems[p.id];
    for (const g of grns) if (backup.grnItems?.[g.id]) s.grnItems[g.id] = backup.grnItems[g.id];
    await saveState(s, before);
    G.cache = Promise.resolve(s);
    G.version = Date.now();
    return { pos: pos.length, grns: grns.length };
  };
  const p = G.queue.then(run, run);
  G.queue = p.catch(() => {});
  return p;
}

// Runs one action from lib/reducer.js against the stored state. Returns { state, result }.
export function apply(type, payload = {}) {
  const run = async () => {
    const before = await cached();
    if (type === "reset") {
      const s = seedState();
      await saveState(s, before);
      G.cache = Promise.resolve(s);
      G.version = Date.now();
      return { state: structuredClone(s), result: null };
    }
    const fn = ACTIONS[type];
    if (!fn) throw new Error(`Unknown action ${type}`);
    const s = structuredClone(before);
    const result = fn(s, payload);
    await saveState(s, before);
    G.cache = Promise.resolve(s);
    G.version = Date.now();
    return { state: structuredClone(s), result };
  };
  const p = G.queue.then(run, run);
  G.queue = p.catch(() => {});
  return p;
}
