import { Router } from "express";
import { asyncHandler, } from "../../middleware/errorHandler";
import { requireAdmin } from "../../middleware/auth";
import {
  createAccountHandler,
  getAccountHandler,
  topUpHandler,
  transferHandler,
} from "./accounts.controller";

export const accountsRouter = Router();
accountsRouter.post("/", asyncHandler(createAccountHandler));
accountsRouter.get("/:id", asyncHandler(getAccountHandler));
accountsRouter.post("/:id/topup", requireAdmin, asyncHandler(topUpHandler));

export const transfersRouter = Router();
transfersRouter.post("/", asyncHandler(transferHandler));