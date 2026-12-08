// Shows what is stored in MongoDB (counts only, no secrets).
import { MongoClient } from "mongodb";
const c = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
await c.connect();
const db = c.db(process.env.MONGODB_DB || undefined);
const out = { database: db.databaseName };
for (const n of ["settings", "pos", "grns", "poItems", "grnItems", "gmailAccounts"]) out[n] = await db.collection(n).countDocuments();
const acc = await db.collection("gmailAccounts").findOne({}, { projection: { _id: 1, lastSync: 1 } });
out.gmail = acc ? `${acc._id} (last sync ${acc.lastSync})` : "none";
console.log(out);
await c.close();
