// Diagnostic: parses recent mails with lib/parse.js and prints what WOULD be imported. Writes nothing.
// Usage: node --env-file=.env scripts/dry-run.js [maxMails] [days]
import { getMessage, listAccounts, searchMessageIds } from "../src/lib/google.js";
import { DEFAULT_QUERY, parseEmail } from "../src/lib/parse.js";

const max = +process.argv[2] || 30, days = +process.argv[3] || 7;
const [acc] = await listAccounts();
const ids = await searchMessageIds(acc.email, `${process.env.GMAIL_QUERY || DEFAULT_QUERY} newer_than:${days}d`, max);
let nPo = 0, nGrn = 0, none = 0;
for (const id of ids) {
  const m = await getMessage(acc.email, id);
  const { pos, grns } = parseEmail(m);
  if (!pos.length && !grns.length) { none++; console.log(`·  (nothing) ${m.from.slice(0, 40)} | ${m.subject.slice(0, 70)}`); continue; }
  for (const p of pos) { nPo++; console.log(`PO  ${p.id.padEnd(14)} ${String(p.buyer).slice(0, 34).padEnd(34)} ₹${p.amount} | by ${p.deliverBy} | ${p.skus} SKU | terms ${p.paymentTermsDays ?? "-"}d | loc "${p.location}" | ${p.items[0] ? p.items[0].join(" / ") : "no rows"}`); }
  for (const g of grns) { nGrn++; console.log(`GRN ${g.id.padEnd(14)} ${String(g.buyer).slice(0, 34).padEnd(34)} ₹${g.grnAmount} of ₹${g.invoiceAmount} | PO ${g.poId || "-"} | inv ${g.invoice || "-"} | ${g.date} | qty ${g.acceptedQty}/${g.expectedQty} | ${g.items.length} rows${g.items[0] ? " e.g. " + g.items[0].join(" / ") : ""}`); }
}
console.log(`\n${ids.length} mails → ${nPo} POs, ${nGrn} GRNs, ${none} with nothing`);
