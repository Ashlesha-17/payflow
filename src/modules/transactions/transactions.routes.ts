import { Router } from "express";
import { asyncHandler } from "../../middleware/errorHandler";
import { listTransactionsHandler } from "./transactions.controller";

// mergeParams lets this router read :id from the path it is mounted on
export const transactionsRouter = Router({ mergeParams: true });
transactionsRouter.get("/", asyncHandler(listTransactionsHandler));