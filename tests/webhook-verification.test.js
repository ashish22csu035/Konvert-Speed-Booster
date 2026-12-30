/* eslint-env node */
// Webhook signature checks, through the same `authenticate.webhook` that the
// webhook routes call. app/shopify.server.js cannot be imported by Node's test
// runner (its imports omit file extensions), so an app with the same library
// and a test secret is built here. No database or network is used.
import "@shopify/shopify-app-react-router/adapters/node";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";

const SECRET = "test-webhook-secret";
const SHOP = "example-shop.myshopify.com";

// Minimal session storage: the webhook check looks for a session but does not
// need one.
const sessionStorage = {
  storeSession: async () => true,
  loadSession: async () => undefined,
  deleteSession: async () => true,
  deleteSessions: async () => true,
  findSessionsByShop: async () => [],
};

const shopify = shopifyApp({
  apiKey: "test-api-key",
  apiSecretKey: SECRET,
  appUrl: "https://app.example.com",
  scopes: [],
  apiVersion: ApiVersion.July26,
  distribution: AppDistribution.AppStore,
  sessionStorage,
  logger: { level: 0 },
});

const sign = (body, secret = SECRET) =>
  crypto.createHmac("sha256", secret).update(body, "utf8").digest("base64");

function webhookRequest({ topic, body, hmac = sign(body), omit = [] }) {
  const headers = {
    "content-type": "application/json",
    "x-shopify-topic": topic,
    "x-shopify-shop-domain": SHOP,
    "x-shopify-hmac-sha256": hmac,
    "x-shopify-api-version": "2026-07",
    "x-shopify-webhook-id": crypto.randomUUID(),
  };
  for (const name of omit) delete headers[name];
  return new Request("https://app.example.com/webhooks/compliance", {
    method: "POST",
    headers,
    body,
  });
}

async function statusOf(promise) {
  try {
    await promise;
    return 200;
  } catch (thrown) {
    assert.ok(thrown instanceof Response, "expected a thrown Response");
    return thrown.status;
  }
}

const shopRedactBody = JSON.stringify({ shop_id: 1, shop_domain: SHOP });

test("a correctly signed webhook is accepted and parsed", async () => {
  const context = await shopify.authenticate.webhook(
    webhookRequest({ topic: "shop/redact", body: shopRedactBody }),
  );

  assert.equal(context.shop, SHOP);
  assert.equal(context.topic, "SHOP_REDACT");
  assert.deepEqual(context.payload, { shop_id: 1, shop_domain: SHOP });
  assert.equal(context.session, undefined);
});

test("a webhook signed with another secret is rejected with 401", async () => {
  const request = webhookRequest({
    topic: "shop/redact",
    body: shopRedactBody,
    hmac: sign(shopRedactBody, "someone-elses-secret"),
  });
  assert.equal(await statusOf(shopify.authenticate.webhook(request)), 401);
});

test("a webhook whose body was changed after signing is rejected with 401", async () => {
  const request = webhookRequest({
    topic: "shop/redact",
    body: JSON.stringify({ shop_id: 1, shop_domain: "victim.myshopify.com" }),
    hmac: sign(shopRedactBody),
  });
  assert.equal(await statusOf(shopify.authenticate.webhook(request)), 401);
});

test("a webhook without its Shopify headers is rejected", async () => {
  const noSignature = webhookRequest({
    topic: "shop/redact",
    body: shopRedactBody,
    omit: ["x-shopify-hmac-sha256"],
  });
  const noShop = webhookRequest({
    topic: "shop/redact",
    body: shopRedactBody,
    omit: ["x-shopify-shop-domain"],
  });

  assert.notEqual(await statusOf(shopify.authenticate.webhook(noSignature)), 200);
  assert.notEqual(await statusOf(shopify.authenticate.webhook(noShop)), 200);
});

test("only POST is accepted", async () => {
  const request = new Request("https://app.example.com/webhooks/compliance");
  assert.equal(await statusOf(shopify.authenticate.webhook(request)), 405);
});
