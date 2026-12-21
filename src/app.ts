import express from "express";
import { pool } from "./db/pool";
import { authenticate, requireAdmin } from "./middleware/auth";
import { errorHandler, notFound } from "./middleware/errorHandler";
import {
  accountsRouter,
  transfersRouter,
} from "./modules/accounts/accounts.routes";
import { merchantsRouter } from "./modules/merchants/merchants.routes";
import { paymentsRouter } from "./modules/payments/payments.routes";
import { transactionsRouter } from "./modules/transactions/transactions.routes";
import { webhooksRouter } from "./modules/webhooks/webhooks.routes";

export const app = express();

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

// Everything below needs a valid API key
app.use("/merchants", authenticate, requireAdmin, merchantsRouter);
app.use("/accounts/:id/transactions", authenticate, transactionsRouter);
app.use("/accounts", authenticate, accountsRouter);
app.use("/transfers", authenticate, transfersRouter);
app.use("/payments", authenticate, paymentsRouter);
app.use("/webhooks", authenticate, webhooksRouter);

app.use(notFound);
app.use(errorHandler);