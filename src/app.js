// Express app: middleware + routes. Started by server.js.
import express from "express";
import cors from "cors";
import compression from "compression";
import { appUrl } from "./lib/google.js";
import { errorHandler } from "./middleware/asyncHandler.js";
import stateRoutes from "./routes/state.js";
import authRoutes from "./routes/auth.js";
import gmailRoutes from "./routes/gmail.js";
import sessionRoutes from "./routes/session.js";
import orderRoutes from "./routes/orders.js";
import bankRoutes from "./routes/bank.js";
import { invoiceRoutes, publicInvoiceRoutes } from "./routes/invoice.js";
import { requireLogin } from "./lib/session.js";
import { audit } from "./middleware/audit.js";

const app = express();
// When deployed behind a proxy/load balancer (Render, Nginx, Cloudflare…), set TRUST_PROXY=1 in .env
// so the visitor's real IP is read from X-Forwarded-For instead of the proxy's address.
if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? +process.env.TRUST_PROXY : process.env.TRUST_PROXY);

app.use(cors({ origin: appUrl(), credentials: true }));
app.use(compression()); // ~700 KB of state → ~70 KB over the wire
app.use(express.json({ limit: "15mb" }));
app.use(audit);

app.get("/api/health", (req, res) => res.json({ ok: true }));
app.use("/api/session", sessionRoutes);
app.use("/api/public/invoice", publicInvoiceRoutes); // signed share links (no sign-in)
// Everything below needs a signed-in user.
app.use("/api/state", requireLogin, stateRoutes);
app.use("/api/auth", requireLogin, authRoutes);
app.use("/api/gmail", requireLogin, gmailRoutes);
app.use("/api/orders", requireLogin, orderRoutes);
app.use("/api/bank", requireLogin, bankRoutes);
app.use("/api/invoice", requireLogin, invoiceRoutes);

app.use((req, res) => res.status(404).json({ error: `Not found: ${req.method} ${req.path}` }));
app.use(errorHandler);

export default app;
