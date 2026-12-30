// T-29: RUM payload validation, percentiles, the rate limiter, and the App
// Proxy endpoint with the Shopify library's real signature check (no
// database: recording is replaced).
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { shopifyApp } from "@shopify/shopify-app-react-router/server";
import { nearestRank, p75Index, rateRumValue, validateRumPayload } from "../app/rum/payload.js";
import { handleRumReport } from "../app/rum/handle-report.server.js";
import { createRateLimiter } from "../app/services/rum.server.js";

const SECRET = "test-proxy-secret-not-real";
const app = shopifyApp({
  apiKey: "test-key",
  apiSecretKey: SECRET,
  appUrl: "https://app.example",
  scopes: [],
  apiVersion: "2026-07",
  distribution: "app_store",
  sessionStorage: {
    storeSession: async () => true,
    loadSession: async () => undefined,
    deleteSession: async () => true,
    deleteSessions: async () => true,
    findSessionsByShop: async () => [],
  },
});
const verify = (request) => app.authenticate.public.appProxy(request);

// A request as Shopify's App Proxy forwards it, signed with `secret`.
function proxyRequest({ shop = "a-shop.myshopify.com", body = { v: 1, page: "product", device: "mobile", metrics: { LCP: 2100, CLS: 0.04 } }, secret = SECRET, method = "POST", tamper } = {}) {
  const params = { shop, path_prefix: "/apps/konvert", timestamp: String(Math.floor(Date.now() / 1000)), logged_in_customer_id: "" };
  const message = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("");
  const signature = createHmac("sha256", secret).update(message).digest("hex");
  const url = new URL("https://app.example/proxy/rum");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set("signature", signature);
  if (tamper) tamper(url);
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(url, method === "POST" ? { method, body: text, headers: { "Content-Type": "text/plain" } } : { method });
}

const allowAll = { hit: async () => true };
function fakeDb(saved) {
  return {
    shop: {
      findUnique: async ({ where }) =>
        where.domain === "a-shop.myshopify.com"
          ? { id: "shop-a", status: "INSTALLED", settings: { rumEnabled: true, optimizationEnabled: true } }
          : where.domain === "off-shop.myshopify.com"
            ? { id: "shop-off", status: "INSTALLED", settings: { rumEnabled: false, optimizationEnabled: true } }
            : null,
    },
    rumSample: { createMany: async ({ data }) => saved.push(...data) },
  };
}

test("valid payloads become samples; everything unexpected is refused", () => {
  assert.deepEqual(validateRumPayload({ v: 1, page: "home", device: "desktop", metrics: { LCP: 1800.5, INP: 120, CLS: 0, FCP: 900, TTFB: 300 } }).value.samples.length, 5);
  const refused = [
    null, [], "x",
    { v: 2, page: "home", device: "mobile", metrics: { LCP: 1 } },
    { v: 1, page: "checkout", device: "mobile", metrics: { LCP: 1 } },
    { v: 1, page: "home", device: "tablet", metrics: { LCP: 1 } },
    { v: 1, page: "home", device: "mobile", metrics: {} },
    { v: 1, page: "home", device: "mobile", metrics: [] },
    { v: 1, page: "home", device: "mobile", metrics: { FID: 10 } },
    { v: 1, page: "home", device: "mobile", metrics: { LCP: -1 } },
    { v: 1, page: "home", device: "mobile", metrics: { LCP: "2000" } },
    { v: 1, page: "home", device: "mobile", metrics: { LCP: 1e9 } },
    { v: 1, page: "home", device: "mobile", metrics: { CLS: Number.NaN } },
    { v: 1, page: "home", device: "mobile", metrics: { LCP: 1 }, url: "https://shop/secret?token=1" },
    { v: 1, page: "home", device: "mobile", metrics: { LCP: 1 }, email: "a@b.c" },
  ];
  for (const body of refused) assert.ok(validateRumPayload(body).error, JSON.stringify(body));
});

test("p75 is the nearest-rank 75th percentile", () => {
  assert.equal(nearestRank([], 0.75), null);
  assert.equal(nearestRank([5], 0.75), 5);
  assert.equal(nearestRank([1, 2, 3, 4], 0.75), 3);
  assert.equal(nearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.75), 8);
  assert.equal(p75Index(4), 2);
  assert.equal(p75Index(1), 0);
  assert.equal(rateRumValue("LCP", 2500), "GOOD");
  assert.equal(rateRumValue("INP", 600), "POOR");
  assert.equal(rateRumValue("CLS", 0.2), "NEEDS_IMPROVEMENT");
});

test("the rate limiter counts per shop per minute, with a local fallback", async () => {
  let time = 0;
  const limiter = createRateLimiter({ limit: 2, now: () => time });
  assert.equal(await limiter.hit("a"), true);
  assert.equal(await limiter.hit("a"), true);
  assert.equal(await limiter.hit("a"), false);
  assert.equal(await limiter.hit("b"), true, "another shop has its own count");
  time = 61_000;
  assert.equal(await limiter.hit("a"), true, "a new minute");

  const broken = createRateLimiter({ limit: 1, redis: { incr: async () => { throw new Error("down"); }, expire: async () => {} } });
  assert.equal(await broken.hit("a"), true);
  assert.equal(await broken.hit("a"), false, "falls back to counting locally");
});

test("a correctly signed report is saved for the signed shop", async () => {
  const saved = [];
  const response = await handleRumReport({ request: proxyRequest(), verify, db: fakeDb(saved), limiter: allowAll });
  assert.equal(response.status, 204);
  assert.deepEqual(saved.map(({ shopId, pageType, device, metric, value }) => ({ shopId, pageType, device, metric, value })), [
    { shopId: "shop-a", pageType: "product", device: "mobile", metric: "LCP", value: 2100 },
    { shopId: "shop-a", pageType: "product", device: "mobile", metric: "CLS", value: 0.04 },
  ]);
});

test("an invalid or missing signature is refused and nothing is saved", async () => {
  const saved = [];
  const cases = [
    proxyRequest({ secret: "wrong-secret" }),
    proxyRequest({ tamper: (url) => url.searchParams.set("shop", "b-shop.myshopify.com") }),
    proxyRequest({ tamper: (url) => url.searchParams.delete("signature") }),
  ];
  for (const request of cases) {
    const response = await handleRumReport({ request, verify, db: fakeDb(saved), limiter: allowAll });
    assert.ok([400, 401].includes(response.status), `status ${response.status}`);
  }
  assert.equal(saved.length, 0);
});

test("bad payloads, methods, sizes and rate limits are refused", async () => {
  const saved = [];
  const db = fakeDb(saved);
  assert.equal((await handleRumReport({ request: proxyRequest({ body: "{not json" }), verify, db, limiter: allowAll })).status, 400);
  assert.equal((await handleRumReport({ request: proxyRequest({ body: { v: 1, page: "home", device: "mobile", metrics: {} } }), verify, db, limiter: allowAll })).status, 400);
  assert.equal((await handleRumReport({ request: proxyRequest({ body: "x".repeat(5000) }), verify, db, limiter: allowAll })).status, 413);
  assert.equal((await handleRumReport({ request: proxyRequest({ method: "GET" }), verify, db, limiter: allowAll })).status, 405);
  assert.equal((await handleRumReport({ request: proxyRequest(), verify, db, limiter: { hit: async () => false } })).status, 429);
  assert.equal(saved.length, 0);
});

test("shops that are unknown or have RUM off get the same answer and nothing is saved", async () => {
  const saved = [];
  for (const shop of ["off-shop.myshopify.com", "unknown-shop.myshopify.com"]) {
    const response = await handleRumReport({ request: proxyRequest({ shop }), verify, db: fakeDb(saved), limiter: allowAll });
    assert.equal(response.status, 204);
  }
  assert.equal(saved.length, 0);
});
