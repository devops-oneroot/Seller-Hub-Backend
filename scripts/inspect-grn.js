// Diagnostic: prints the product-row section of one GRN PDF by GRN number. Read-only.
import { getMessage, listAccounts, searchMessageIds } from "../src/lib/google.js";
const grn = process.argv[2];
const [acc] = await listAccounts();
const [id] = await searchMessageIds(acc.email, `"${grn}"`, 1);
const m = await getMessage(acc.email, id);
const L = m.docText.split("\n").map((l) => l.trim()).filter(Boolean);
const s = L.findIndex((l) => /^Rate Amount/.test(l));
L.slice(s, s + 30).forEach((l) => console.log("  |", l.slice(0, 220)));
process.exit(0);
