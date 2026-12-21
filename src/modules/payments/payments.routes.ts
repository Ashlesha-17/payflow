import { Router } from "express";
import { asyncHandler } from "../../middleware/errorHandler";
import {
  authorizeHandler,
  captureHandler,
  createPaymentHandler,
  getPaymentHandler,
  refundHandler,
  voidHandler,
} from "./payments.controller";

export const paymentsRouter = Router();
paymentsRouter.post("/", asyncHandler(createPaymentHandler));
paymentsRouter.get("/:id", asyncHandler(getPaymentHandler));
paymentsRouter.post("/:id/authorize", asyncHandler(authorizeHandler));
paymentsRouter.post("/:id/capture", asyncHandler(captureHandler));
paymentsRouter.post("/:id/void", asyncHandler(voidHandler));
paymentsRouter.post("/:id/refund", asyncHandler(refundHandler));