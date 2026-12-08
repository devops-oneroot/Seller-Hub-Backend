// Diagnostic: shows how PO/GRN mails in the connected inbox are worded, so lib/parse.js can be tuned.
// Read-only. Prints sender, subject, attachment names and only the lines that look like PO/GRN/order details.
// Usage: node --env-file=.env scripts/inspect-mail.js [maxMails]
import { getMessage, listAccounts, searchMessageIds } from "../src/lib/google.js";
import { DEFAULT_QUERY } from "../src/lib/parse.js";

const max = +process.argv[2] || 25;
const [acc] = await listAccounts();
if (!acc) { console.log("No Gmail account connected"); process.exit(1); }

const ids = await searchMessageIds(acc.email, `${process.env.GMAIL_QUERY || DEFAULT_QUERY} newer_than:90d`, max);
console.log(`${acc.email}: ${ids.length} matching mails (showing up to ${max})\n`);

const INTEREST = /(P\.?\s?O\.?\b|purchase\s*order|order\s*(no|number|id|#)|GRN|goods\s*receipt|invoice|payment|amount|total|deliver|buyer|bill\s*to|vendor|supplier)/i;
const senders = {};
for (const id of ids) {
  const m = await getMessage(acc.email, id).catch((e) => ({ error: e.message }));
  if (m.error) { console.log("!", m.error); continue; }
  const domain = (m.from.match(/@([\w.-]+)/) || [])[1] || m.from;
  senders[domain] = (senders[domain] || 0) + 1;
  console.log("────────────────────────────────────────");
  console.log("FROM:   ", m.from);
  console.log("SUBJECT:", m.subject);
  console.log("DATE:   ", m.date, "| attachments:", m.attachments.map((a) => a.filename).join(", ") || "none", "| pdf text:", m.docText ? `${m.docText.length} chars` : "none");
  const lines = (m.subject + "\n" + m.text).split(/\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l && l.length < 200 && INTEREST.test(l));
  [...new Set(lines)].slice(0, 15).forEach((l) => console.log("   ·", l));
}
console.log("\nMails by sender domain:", senders);
