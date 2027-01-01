import http from "k6/http";
import { check } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const ADMIN_KEY = __ENV.ADMIN_KEY;
const WALLETS = Number(__ENV.WALLETS || 200);
const SCALE = Number(__ENV.SCALE || 1); // multiplies every request rate
const DURATION = __ENV.DURATION || "30s";

const rate = (perSecond) => Math.max(1, Math.round(perSecond * SCALE));

export const options = {
  scenarios: {
    // 60 transfers per second between random wallets
    transfers: {
      executor: "constant-arrival-rate",
      exec: "transfer",
      rate: rate(60),
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
    // 15 payments per second, each one create + authorize + capture (3 requests)
    payments: {
      executor: "constant-arrival-rate",
      exec: "paymentFlow",
      rate: rate(15),
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
    // 60 history reads per second (2 requests each)
    reads: {
      executor: "constant-arrival-rate",
      exec: "readHistory",
      rate: rate(60),
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"], // fewer than 1% of requests may fail
    http_req_duration: ["p(95)<500"], // 95% of requests faster than 500 ms
    "http_req_duration{scenario:transfers}": ["p(95)<400"],
    "http_req_duration{scenario:payments}": ["p(95)<500"],
    "http_req_duration{scenario:reads}": ["p(95)<300"],
    checks: ["rate>0.99"],
  },
};

function params(key, extra) {
  return {
    headers: Object.assign(
      { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      extra || {}
    ),
  };
}

function post(path, body, key, extra) {
  return http.post(`${BASE}${path}`, JSON.stringify(body || {}), params(key, extra));
}

function mustBe(res, status, what) {
  if (res.status !== status) {
    throw new Error(`setup failed at ${what}: HTTP ${res.status} ${res.body}`);
  }
  return res.json();
}

// Runs once before the test: a merchant, a bank, a shop and funded customer wallets
export function setup() {
  if (!ADMIN_KEY) throw new Error("Pass your admin key: -e ADMIN_KEY=pf_live_...");

  const merchant = mustBe(post("/merchants", { name: `loadtest-${Date.now()}` }, ADMIN_KEY), 201, "merchant");
  const bank = mustBe(post("/accounts", { ownerRef: "loadtest-bank", type: "system" }, ADMIN_KEY), 201, "bank");
  const shop = mustBe(post("/accounts", { ownerRef: "shop" }, merchant.apiKey), 201, "shop");

  const wallets = [];
  for (let i = 0; i < WALLETS; i++) {
    const wallet = mustBe(post("/accounts", { ownerRef: `wallet-${i}` }, merchant.apiKey), 201, "wallet");
    mustBe(
      post(`/accounts/${wallet.id}/topup`, { bankAccountId: bank.id, amount: 100000000 }, ADMIN_KEY),
      201,
      "top-up"
    );
    wallets.push(wallet.id);
  }
  return { key: merchant.apiKey, shop: shop.id, wallets };
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const unique = (prefix) => `${prefix}-${__VU}-${__ITER}-${Date.now()}`;

export function transfer(data) {
  const from = pick(data.wallets);
  let to = pick(data.wallets);
  if (to === from) to = data.wallets[(data.wallets.indexOf(from) + 1) % data.wallets.length];

  const res = post("/transfers", { fromId: from, toId: to, amount: 100 }, data.key, {
    "Idempotency-Key": unique("t"),
  });
  check(res, { "transfer 201": (r) => r.status === 201 });
}

export function paymentFlow(data) {
  const created = post(
    "/payments",
    { payerAccountId: pick(data.wallets), merchantAccountId: data.shop, amount: 100 },
    data.key,
    { "Idempotency-Key": unique("p") }
  );
  if (!check(created, { "payment created 201": (r) => r.status === 201 })) return;

  const id = created.json().id;
  const authorized = post(`/payments/${id}/authorize`, {}, data.key);
  if (!check(authorized, { "payment authorized 200": (r) => r.status === 200 })) return;

  const captured = post(`/payments/${id}/capture`, {}, data.key);
  check(captured, { "payment captured 200": (r) => r.status === 200 });
}

export function readHistory(data) {
  const id = pick(data.wallets);
  const history = http.get(`${BASE}/accounts/${id}/transactions?limit=20`, params(data.key));
  check(history, { "history 200": (r) => r.status === 200 });
  const account = http.get(`${BASE}/accounts/${id}`, params(data.key));
  check(account, { "account 200": (r) => r.status === 200 });
}