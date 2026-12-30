/**
 * @file Receives Shopify's `app/uninstalled` webhook (POST
 * /webhooks/app/uninstalled), sent when a store removes the app.
 *
 * authenticate.webhook verifies the HMAC signature first: an invalid signature
 * gets 401 and a malformed request 400, before this code runs. Then
 * handleAppUninstalled (services/shop-lifecycle.server.js) deletes the shop's
 * sessions, marks the shop UNINSTALLED and resets its storefront sync state.
 * Settings and audits are kept until Shopify's shop/redact webhook, 48 hours
 * later (routes/webhooks.compliance.jsx). Safe to receive more than once.
 * Returns an empty 200 response.
 *
 * Subscribed in shopify.app.konvert-speed-booster.toml.
 */
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleAppUninstalled } from "../services/shop-lifecycle.server";

export const action = async ({ request }) => {
  const { shop, topic, webhookId } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook ${webhookId} for ${shop}`);
  await handleAppUninstalled(db, shop);

  return new Response();
};
