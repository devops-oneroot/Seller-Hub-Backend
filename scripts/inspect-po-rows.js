// Diagnostic: shows the product-row section of one Scootsy PO PDF. Read-only.
import { getMessage, listAccounts, searchMessageIds } from "../src/lib/google.js";
const [acc] = await listAccounts();
const [id] = await searchMessageIds(acc.email, "from:scootsy.com newer_than:7d", 1);
const m = await getMessage(acc.email, id);
const L = m.docText.split("\n").map((l) => l.trim()).filter(Boolean);
const start = L.findIndex((l) => /^Rate Amt/.test(l));
console.log(m.subject);
L.slice(start, start + 40).forEach((l) => console.log("  |", l.slice(0, 200)));
console.log("  ...");
L.slice(-25).forEach((l) => console.log("  |", l.slice(0, 200)));
