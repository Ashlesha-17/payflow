import { createHmac, timingSafeEqual } from "crypto";
import express from "express";

const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_paste_your_endpoint_secret";
const seen = new Set<string>(); // use a database table in real life

function verify(header: string, rawBody: string, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)])
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? "")) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false; // too old: replay protection

  const expected = createHmac("sha256", SECRET).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const app = express();

// IMPORTANT: use the RAW body. If you parse JSON first, the bytes change and the signature fails.
app.post("/hook", express.raw({ type: "application/json" }), (req, res) => {
  const body = (req.body as Buffer).toString("utf8");

  if (!verify(String(req.header("payflow-signature") ?? ""), body)) {
    console.log("REJECTED: bad signature");
    return res.status(400).end();
  }

  const eventId = String(req.header("payflow-event-id"));
  if (seen.has(eventId)) {
    console.log("duplicate delivery, ignoring:", eventId); // retries repeat the same event id
    return res.status(200).end();
  }
  seen.add(eventId);

  const event = JSON.parse(body);
  console.log("verified:", event.type, event.data.payment?.id, event.data.payment?.status);
  res.status(200).end(); // reply 2xx quickly, do heavy work afterwards
});

app.listen(4000, () => console.log("Receiver listening on http://127.0.0.1:4000/hook"));