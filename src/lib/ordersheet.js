// Reads a buyer's requirement sheet (a screenshot posted in their WhatsApp group) into rows:
//   Code | Item name | HP product | UOM | Quantity | vendor
// OCR runs locally with tesseract.js; nothing is sent to an outside service.
import { createWorker } from "tesseract.js";

let worker; // started once, reused (first start downloads the English model, ~10 MB)
const getWorker = () => (worker ||= createWorker("eng").catch((e) => { worker = null; throw e; }));

const NUM = /^\d+(?:[.,]\d+)?$/;
export function parseSheetText(text) {
  const items = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[|“”"‘’]/g, " ").replace(/\s+/g, " ").trim();
    const m = line.match(/^(\d{6,9})\s+(.+)$/); // rows start with the item code; the header row does not
    if (!m) continue;
    const toks = m[2].split(" ");
    const hpAt = toks.findIndex((t, i) => i > 0 && /^\d{5,7}$/.test(t)); // HP product id ends the item name
    if (hpAt < 0) continue;
    const rest = toks.slice(hpAt + 1);
    let qAt = -1;
    for (let i = rest.length - 1; i >= 1; i--) if (NUM.test(rest[i])) { qAt = i; break; } // quantity: last plain number, after the UOM
    if (qAt < 0) continue;
    items.push({
      code: m[1],
      name: toks.slice(0, hpAt).join(" "),
      hpId: toks[hpAt],
      uom: rest.slice(0, qAt).join(" ").replace(/(\d)\s*-\s*(\d)/g, "$1-$2").replace(/^(\d{3}(?:-\d{3})?)9$/, "$1g"), // OCR reads a trailing "g" as "9"
      qty: +rest[qAt].replace(",", "."),
      vendor: rest.slice(qAt + 1).join(" "),
    });
  }
  return items;
}

export async function readSheet(image) {
  const w = await getWorker();
  const { data } = await w.recognize(image);
  return { items: parseSheetText(data.text), text: data.text };
}
