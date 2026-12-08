// Starting data for the Oneroot Seller Hub. Empty by default: fill these in, or connect a backend.
//
// Shapes:
//   user:      { name }
//   outlets:   [{ id, name, address }]
//   locations: { "<location code>": "<city>" }
//   catalogue: [{ name, unit, price, img }]
//   pos:       [[id, skus, weightKg, deliverBy "YYYY-MM-DD", amount, location, status]]
//   poItems:   { "<po id>": [[name, price, unit, qty]] }
//   grns:      [[id, invoice, grnAmount, invoiceAmount, date "YYYY-MM-DD", status]]
//   grnItems:  { "<grn id>": [[name, price, unit, invoicedQty, grnQty]] }
//   users:     [{ name, phone, email, role }]
export const SEED = {
  user: { name: "" },
  outlets: [],
  locations: {},
  catalogue: [],
  pos: [],
  poItems: {},
  grns: [],
  grnItems: {},
  users: [],
};
