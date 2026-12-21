import express from "express";
import { pool } from "./db/pool";
import { errorHandler, notFound } from "./middleware/errorHandler";
import {
  accountsRouter,
  transfersRouter,
} from "./modules/accounts/accounts.routes";

export const app = express();

app.use(express.json());

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "db_unavailable" });
  }
});

app.use("/accounts", accountsRouter);
app.use("/transfers", transfersRouter);

app.use(notFound);
app.use(errorHandler);