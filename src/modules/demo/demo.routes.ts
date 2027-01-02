import { Router } from "express";
import { asyncHandler } from "../../middleware/errorHandler";
import { rateLimit } from "../../middleware/rateLimit";
import { createAccount, topUp } from "../accounts/accounts.service";
import { createMerchantWithKey } from "../auth/apiKeys";

export const demoRouter = Router();

// public route, so limit by IP: 5 at once, then 1 per minute
demoRouter.use(
  rateLimit({ name: "demo", capacity: 5, refillPerSec: 1 / 60, key: (req) => req.ip })
);

demoRouter.post(
  "/session",
  asyncHandler(async (_req, res) => {
    const { merchantId, apiKey } = await createMerchantWithKey("Demo", "merchant");
    const bank = await createAccount("demo-bank", "system", null);

    const accounts = [];
    for (const name of ["Alice", "Bob", "Demo Shop"]) {
      const account = await createAccount(name, "user", merchantId);
      if (name !== "Demo Shop") await topUp(bank.id, account.id, 100_000); // ₹1000
      accounts.push(account.id);
    }

    res.status(201).json({ apiKey, accounts });
  })
);