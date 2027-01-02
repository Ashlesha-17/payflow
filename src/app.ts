import express from "express";
import cors from "cors";
import { env } from "./config/env";
import { pool } from "./db/pool";
import { authenticate, requireAdmin } from "./middleware/auth";
import { errorHandler, notFound } from "./middleware/errorHandler";
import { rateLimit } from "./middleware/rateLimit";
import {
  accountsRouter,
  transfersRouter,
} from "./modules/accounts/accounts.routes";
import { fundingsRouter } from "./modules/fundings/fundings.routes";
import { merchantsRouter } from "./modules/merchants/merchants.routes";
import { paymentsRouter } from "./modules/payments/payments.routes";
import { providerRouter } from "./modules/provider/provider.routes";
import { reconciliationRouter } from "./modules/reconciliation/reconciliation.routes";
import { transactionsRouter } from "./modules/transactions/transactions.routes";
import { webhooksRouter } from "./modules/webhooks/webhooks.routes";
import { demoRouter } from "./modules/demo/demo.routes";

export const app = express();

app.set("trust proxy", 1);
app.use(cors({ origin: process.env.FRONTEND_ORIGIN ?? "http://localhost:5173" }));
app.use(express.json());

// Public
app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "db_unavailable" });
  }
});

// One bucket per API key. Reads cost 1 token, anything that writes costs 2.
const apiRateLimit = rateLimit({
  name: "api-key",
  capacity: env.RATE_LIMIT_CAPACITY,
  refillPerSec: env.RATE_LIMIT_REFILL_PER_SEC,
  key: (_req, res) => res.locals.auth?.keyId,
  cost: (req) => (req.method === "GET" ? 1 : 2),
});

if (process.env.DEMO_ENABLED === "true") app.use("/demo", demoRouter);
// Everything below needs a valid API key, and is rate limited per key
app.use(
  [
    "/merchants",
    "/accounts",
    "/transfers",
    "/payments",
    "/webhooks",
    "/fundings",
    "/provider",
    "/reconciliation",
  ],
  authenticate,
  apiRateLimit
);

app.use("/merchants", requireAdmin, merchantsRouter);
app.use("/accounts/:id/transactions", transactionsRouter);
app.use("/accounts", accountsRouter);
app.use("/transfers", transfersRouter);
app.use("/payments", paymentsRouter);
app.use("/webhooks", webhooksRouter);
app.use("/fundings", fundingsRouter);
app.use("/reconciliation", requireAdmin, reconciliationRouter);

// Demo controls for the simulated bank: admin only, never in production
if (process.env.NODE_ENV !== "production") {
  app.use("/provider", requireAdmin, providerRouter);
}

app.use(notFound);
app.use(errorHandler);