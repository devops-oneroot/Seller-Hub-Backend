// Diagnostic: prints the first lines of the PDF text for one mail per sender, to tune lib/parse.js.
// Read-only. Usage: node --env-file=.env scripts/inspect-pdf.js [lines]
import { getMessage, listAccounts, searchMessageIds } from "../src/lib/google.js";

const lines = +process.argv[2] || 45;
const [acc] = await listAccounts();
const ids = await searchMessageIds(acc.email, '(from:scootsy.com OR from:mokshepl.com OR from:firstclub.co.in OR from:ninjacart.com OR from:jupiterkart.in) newer_than:30d', 40);
const seen = new Set();
for (const id of ids) {
  const m = await getMessage(acc.email, id);
  const key = (m.from.match(/@([\w.-]+)/) || [])[1] + (/GRN/i.test(m.subject) ? ":GRN" : ":PO");
  if (seen.has(key)) continue;
  seen.add(key);
  console.log(`\n================ ${key} | ${m.subject}`);
  console.log("attachments:", m.attachments.map((a) => `${a.filename} (${a.mimeType})`).join(", "));
  (m.docText || "(no pdf text)").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, lines).forEach((l) => console.log("  |", l.slice(0, 180)));
}
