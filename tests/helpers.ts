import request from "supertest";
import { app } from "../src/app";
import { createMerchantWithKey } from "../src/modules/auth/apiKeys";

export async function makeKey(role: "admin" | "merchant" = "merchant") {
  const { merchantId, apiKey } = await createMerchantWithKey(`test-${role}`, role);
  return { merchantId, apiKey };
}

// Small wrapper: every request carries the given API key
export function as(apiKey: string) {
  const auth = `Bearer ${apiKey}`;
  return {
    get: (url: string) => request(app).get(url).set("Authorization", auth),
    post: (url: string) => request(app).post(url).set("Authorization", auth),
    delete: (url: string) => request(app).delete(url).set("Authorization", auth),
  };
}