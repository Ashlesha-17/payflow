import { isIP } from "net";
import { ValidationError } from "../../errors";

const BLOCKED_NAME = /^(localhost|.+\.(local|internal|localhost))$/i;

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) || // link-local, includes cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

// ALLOW_LOCAL_WEBHOOKS=true is for local development and tests only.
export function assertSafeWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("Invalid webhook URL");
  }
  if (url.username || url.password) {
    throw new ValidationError("Webhook URL must not contain credentials");
  }

  if (process.env.ALLOW_LOCAL_WEBHOOKS === "true") {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ValidationError("Webhook URL must use http or https");
    }
    return url;
  }

  if (url.protocol !== "https:") throw new ValidationError("Webhook URL must use https");

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVersion = isIP(host);
  if (
    BLOCKED_NAME.test(host) ||
    ipVersion === 6 || // IPv6 literals are rejected outright
    (ipVersion === 4 && isPrivateIPv4(host))
  ) {
    throw new ValidationError("Webhook URL must point to a public host");
  }
  return url;
}