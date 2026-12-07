import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.COOKIE_SECURE = "false";
process.env.RMW_API_URL = "https://rmw.test";
process.env.RMW_API_KEY = "test-key";
process.env.BILLING_ALLOWED_HOSTS = "pay.test";

const { app } = await import("../index.mjs");
const { redis } = await import("../redis.mjs");
const { saveSession } = await import("../auth/session.mjs");
const { SESSION_COOKIE, CSRF_COOKIE } = await import("../config.mjs");
const uuid = "c6810e6c-8a69-42b1-b298-8b07d8378987";
const originalFetch = globalThis.fetch;
let checkoutCalls;
let cancelCalls;
let checkoutAnswer;
let autoRenewAnswer;

const cookies = [`${SESSION_COOKIE}=autorenew-test`, `${CSRF_COOKIE}=test-csrf`];

function checkout(body) {
  return request(app).post("/api/checkout").set("Cookie", cookies).set("X-CSRF-Token", "test-csrf").send(body);
}

beforeEach(async () => {
  await redis.flushdb();
  await saveSession("autorenew-test", { userUuid: uuid, email: "autorenew@example.com", csrf: "test-csrf" });
  checkoutCalls = [];
  cancelCalls = 0;
  checkoutAnswer = () => ({ status: 200, body: { payment_url: "https://bank.example/confirm/1" } });
  autoRenewAnswer = { status: 200, body: { ok: true, auto_renew: { enabled: true, status: "active", amount: 455, interval: "monthly", interval_count: 1, next_charge_at: "2027-01-06T10:00:00Z" } } };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (path === "/v1/payments/list") return json([{ id: 2, type: "sbp" }, { id: 11, type: "card" }, { id: 13, type: "crypto" }]);
    if (path === "/v1/payments/methods") return json([{ id: 2, provider: "cashera" }, { id: 11, provider: "cashera" }, { id: 13, provider: "platega" }]);
    if (path === "/v1/products/list") {
      return json([
        { name: "basic_1m", price: 455, duration: "720h", type: "new_tariff", auto_renew: true },
        { name: "traffic_20gb", price: 150, type: "traffic", auto_renew: false },
      ]);
    }
    if (path === "/v1/auth/session") return json({ exists: true, user: { userUuid: uuid } });
    if (path === "/v1/billing/checkout") {
      checkoutCalls.push(JSON.parse(options.body));
      const a = checkoutAnswer();
      return json(a.body, a.status);
    }
    if (path === `/v1/users/${uuid}/auto-renew`) return json(autoRenewAnswer.body, autoRenewAnswer.status);
    if (path === `/v1/users/${uuid}/auto-renew/cancel`) {
      cancelCalls++;
      return json({ ok: true, cancelled: 1 });
    }
    throw new Error(`Unexpected request: ${path}`);
  };
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(async () => { await redis.quit(); });

describe("auto-renew checkout", () => {
  it("passes auto_renew to RMW for a cashera method and accepts the provider's confirmation link", async () => {
    const r = await checkout({ product_key: "sub_1m", payment_method: 2, auto_renew: true, auto_renew_consent: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.payment_url, "https://bank.example/confirm/1");
    assert.equal(checkoutCalls[0].auto_renew, true);
    assert.equal(checkoutCalls[0].auto_renew_consent, true);
  });

  it("needs the consent box", async () => {
    const r = await checkout({ product_key: "sub_1m", payment_method: 2, auto_renew: true });
    assert.equal(r.status, 400);
    assert.equal(checkoutCalls.length, 0);
  });

  it("refuses a cashera method other than SBP", async () => {
    const r = await checkout({ product_key: "sub_1m", payment_method: 11, auto_renew: true, auto_renew_consent: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "auto_renew_unavailable");
    assert.equal(checkoutCalls.length, 0);
  });

  it("refuses a non-cashera method", async () => {
    const r = await checkout({ product_key: "sub_1m", payment_method: 13, auto_renew: true, auto_renew_consent: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "auto_renew_unavailable");
    assert.equal(checkoutCalls.length, 0);
  });

  it("refuses a tariff RMW marks as not renewable", async () => {
    const r = await checkout({ product_key: "traffic_20gb", payment_method: 2, auto_renew: true, auto_renew_consent: true });
    assert.equal(r.status, 400);
    assert.equal(checkoutCalls.length, 0);
  });

  it("keeps the strict host list for ordinary payments", async () => {
    const r = await checkout({ product_key: "sub_1m", payment_method: 2 });
    assert.equal(r.status, 502);
    assert.equal(checkoutCalls[0].auto_renew, undefined);
  });

  it("reports an already active auto-renewal", async () => {
    checkoutAnswer = () => ({ status: 409, body: { error: "auto-renewal is already on" } });
    const r = await checkout({ product_key: "sub_1m", payment_method: 2, auto_renew: true, auto_renew_consent: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "auto_renew_active");
  });
});

describe("auto-renew in the cabinet", () => {
  it("shows the state", async () => {
    const r = await request(app).get("/api/me/auto-renew").set("Cookie", cookies);
    assert.equal(r.status, 200);
    assert.equal(r.body.auto_renew.enabled, true);
    assert.equal(r.body.auto_renew.amount, 455);
  });

  it("treats an RMW without the route as off", async () => {
    autoRenewAnswer = { status: 404, body: { error: "not found" } };
    const r = await request(app).get("/api/me/auto-renew").set("Cookie", cookies);
    assert.equal(r.status, 200);
    assert.equal(r.body.auto_renew.enabled, false);
  });

  it("cancels", async () => {
    const r = await request(app).post("/api/me/auto-renew/cancel").set("Cookie", cookies).set("X-CSRF-Token", "test-csrf");
    assert.equal(r.status, 200);
    assert.equal(cancelCalls, 1);
  });
});
