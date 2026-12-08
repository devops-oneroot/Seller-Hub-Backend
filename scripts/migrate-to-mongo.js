// Copies data/hub.json into MongoDB, writing only records that are missing or different. Safe to run again.
import { promises as fs } from "fs";
import { loadState, saveState } from "../src/lib/storage.js";
import { seedState } from "../src/lib/reducer.js";
const file = JSON.parse(await fs.readFile("data/hub.json", "utf8"));
const inDb = await loadState(seedState);
await saveState(file, inDb);
const after = await loadState(seedState);
console.log(`MongoDB now: ${after.pos.length} POs, ${after.grns.length} GRNs, ${Object.keys(after.poItems).length} PO item lists, ${Object.keys(after.grnItems).length} GRN item lists`);
process.exit(0);
