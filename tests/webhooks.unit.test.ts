import { ValidationError } from "../src/errors";
import { computeBackoffMs } from "../src/modules/webhooks/delivery";
import { signPayload, verifySignature } from "../src/modules/webhooks/signature";
import { assertSafeWebhookUrl } from "../src/modules/webhooks/urlSafety";

const secret = "whsec_test";
const body = JSON.stringify({ hello: "world" });
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  delete process.env.ALLOW_LOCAL_WEBHOOKS;
});

describe("webhook signatures", () => {
  it("verifies a valid signature", () => {
    expect(verifySignature(secret, signPayload(secret, now(), body), body)).toBe(true);
  });

  it("rejects a tampered body, the wrong secret and malformed headers", () => {
    const header = signPayload(secret, now(), body);
    expect(verifySignature(secret, header, body + " ")).toBe(false);
    expect(verifySignature("whsec_other", header, body)).toBe(false);
    for (const bad of ["", "garbage", "t=abc,v1=00", `t=${now()}`, `v1=${"0".repeat(64)}`]) {
      expect(verifySignature(secret, bad, body)).toBe(false);
    }
  });

  it("rejects timestamps outside the tolerance window (replay protection)", () => {
    const header = signPayload(secret, now() - 3600, body);
    expect(verifySignature(secret, header, body)).toBe(false);
    expect(verifySignature(secret, header, body, 7200)).toBe(true);
  });
});

describe("retry backoff", () => {
  it("doubles each attempt and caps at one hour", () => {
    expect(computeBackoffMs(1)).toBe(5000);
    expect(computeBackoffMs(2)).toBe(10000);
    expect(computeBackoffMs(3)).toBe(20000);
    expect(computeBackoffMs(20)).toBe(3_600_000);
  });
});

describe("webhook URL safety", () => {
  it("accepts public https URLs", () => {
    expect(assertSafeWebhookUrl("https://example.com/hooks/payflow").hostname).toBe("example.com");
  });

  it("blocks http, localhost, private and cloud-metadata addresses", () => {
    for (const url of [
      "http://example.com/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://10.1.2.3/x",
      "https://192.168.1.10/x",
      "https://172.16.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/x",
      "https://printer.local/x",
    ]) {
      expect(() => assertSafeWebhookUrl(url)).toThrow(ValidationError);
    }
  });

  it("rejects credentials, other schemes and garbage", () => {
    for (const url of ["https://user:pw@example.com/x", "ftp://example.com/x", "not a url", ""]) {
      expect(() => assertSafeWebhookUrl(url)).toThrow(ValidationError);
    }
  });

  it("allows local http only when ALLOW_LOCAL_WEBHOOKS=true", () => {
    process.env.ALLOW_LOCAL_WEBHOOKS = "true";
    expect(() => assertSafeWebhookUrl("http://127.0.0.1:4000/hook")).not.toThrow();
    expect(() => assertSafeWebhookUrl("ftp://127.0.0.1/x")).toThrow(ValidationError);
  });
});