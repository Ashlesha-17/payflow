import { Router } from "express";
import { z } from "zod";
import { getAuth } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/errorHandler";
import {
  createEndpoint,
  deactivateEndpoint,
  listDeliveries,
  listEndpoints,
  retryDelivery,
} from "./webhooks.service";

const idSchema = z.string().uuid();
const endpointBody = z.object({ url: z.string().min(1).max(2000) });
const deliveriesQuery = z.object({
  status: z.enum(["pending", "delivered", "dead"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const webhooksRouter = Router();

webhooksRouter.post(
  "/endpoints",
  asyncHandler(async (req, res) => {
    const { url } = endpointBody.parse(req.body);
    res.status(201).json(await createEndpoint(getAuth(res).merchantId, url));
  })
);

webhooksRouter.get(
  "/endpoints",
  asyncHandler(async (_req, res) => {
    res.json(await listEndpoints(getAuth(res).merchantId));
  })
);

webhooksRouter.delete(
  "/endpoints/:id",
  asyncHandler(async (req, res) => {
    await deactivateEndpoint(getAuth(res).merchantId, idSchema.parse(req.params.id));
    res.status(204).end();
  })
);

webhooksRouter.get(
  "/deliveries",
  asyncHandler(async (req, res) => {
    const query = deliveriesQuery.parse(req.query);
    res.json(await listDeliveries(getAuth(res).merchantId, query));
  })
);

webhooksRouter.post(
  "/deliveries/:id/retry",
  asyncHandler(async (req, res) => {
    res.json(await retryDelivery(getAuth(res).merchantId, idSchema.parse(req.params.id)));
  })
);