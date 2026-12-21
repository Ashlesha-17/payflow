import type { NextFunction, Request, Response } from "express";
import { ForbiddenError, UnauthorizedError } from "../errors";
import type { AuthContext } from "../modules/auth/apiKeys";
import { verifyApiKey } from "../modules/auth/apiKeys";

// Expects:  Authorization: Bearer pf_live_...
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  try {
    const [scheme, token] = (req.header("authorization") ?? "").split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) throw new UnauthorizedError();

    const auth = await verifyApiKey(token);
    if (!auth) throw new UnauthorizedError();

    res.locals.auth = auth;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAdmin(_req: Request, res: Response, next: NextFunction) {
  if (res.locals.auth?.role !== "admin") return next(new ForbiddenError());
  next();
}

export function getAuth(res: Response): AuthContext {
  return res.locals.auth as AuthContext;
}