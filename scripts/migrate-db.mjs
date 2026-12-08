// One-off migration: copy every collection from the current (source) database to a target database.
// Reads config from backend/.env. SOURCE is the live MONGODB_URI (+ its database, or MONGODB_DB).
// TARGET is TARGET_URI (defaults to the same cluster) and TARGET_DB (required — the "main" database name).
//
// Run from backend/ with the env file, e.g.:
//   node --env-file=.env scripts/migrate-db.mjs backup        # dump source to data/db-backup-<ts>/ (always do this first)
//   node --env-file=.env scripts/migrate-db.mjs dry           # show source vs target counts, write nothing
//   TARGET_DB=sellerhub node --env-file=.env scripts/migrate-db.mjs copy   # upsert every doc into the target
//
// Safe by design: upserts by _id (re-runnable), never drops anything, and refuses to copy onto the same database.
import { MongoClient } from "mongodb";
import fs from "node:fs";
import path from "node:path";

const COLLECTIONS = ["settings", "pos", "poItems", "grns", "grnItems", "integrations", "logins", "loginEvents", "gmailAccounts", "auditLog"];
const mode = process.argv[2] || "dry";
const srcUri = process.env.MONGODB_URI;
const tgtUri = process.env.TARGET_URI || srcUri;
const srcDbName = process.env.MONGODB_DB || undefined; // undefined -> from the URI (e.g. /test)
const tgtDbName = process.env.TARGET_DB || undefined;
if (!srcUri) { console.error("MONGODB_URI is not set."); process.exit(1); }

const srcClient = new MongoClient(srcUri, { serverSelectionTimeoutMS: 15000 });
const tgtClient = tgtUri === srcUri ? srcClient : new MongoClient(tgtUri, { serverSelectionTimeoutMS: 15000 });
await srcClient.connect(); if (tgtClient !== srcClient) await tgtClient.connect();
const src = srcClient.db(srcDbName);
const tgt = tgtClient.db(tgtDbName);
console.log(`SOURCE: ${src.databaseName}   TARGET: ${tgt.databaseName}   MODE: ${mode}`);

if (mode === "backup") {
  const dir = path.join(process.cwd(), "data", `db-backup-${src.databaseName}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const c of COLLECTIONS) {
    const docs = await src.collection(c).find({}).toArray();
    fs.writeFileSync(path.join(dir, `${c}.json`), JSON.stringify(docs));
    console.log(`  ${c}: ${docs.length} docs -> ${c}.json`);
  }
  console.log(`Backup written to ${dir}`);
} else {
  if (mode === "copy" && src.databaseName === tgt.databaseName && srcUri === tgtUri) { console.error("Refusing to copy onto the same database. Set TARGET_DB (and/or TARGET_URI)."); process.exit(1); }
  let totalIn = 0, totalOut = 0;
  for (const c of COLLECTIONS) {
    const docs = await src.collection(c).find({}).toArray();
    const have = await tgt.collection(c).countDocuments();
    totalIn += docs.length;
    if (mode === "copy") {
      let n = 0;
      for (let i = 0; i < docs.length; i += 500) {
        const batch = docs.slice(i, i + 500).map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }));
        if (batch.length) { const r = await tgt.collection(c).bulkWrite(batch, { ordered: false }); n += (r.upsertedCount || 0) + (r.modifiedCount || 0) + (r.matchedCount || 0); }
      }
      totalOut += n;
      console.log(`  ${c}: source ${docs.length} · target had ${have} · wrote ${n}`);
    } else {
      console.log(`  ${c}: source ${docs.length} · target has ${have}`);
    }
  }
  console.log(mode === "copy" ? `Done. ${totalOut} docs written from ${totalIn} source docs.` : `Dry run only — nothing written. ${totalIn} docs in source.`);
}
await srcClient.close(); if (tgtClient !== srcClient) await tgtClient.close();
process.exit(0);
