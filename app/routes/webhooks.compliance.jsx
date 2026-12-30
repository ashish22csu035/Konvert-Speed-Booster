/**
 * @file Receives Shopify's three mandatory privacy compliance webhooks (POST
 * /webhooks/compliance): customers/data_request, customers/redact and
 * shop/redact. Every App Store app must handle them, whether or not it stores
 * personal data.
 *
 * authenticate.webhook verifies the HMAC signature first: an invalid signature
 * gets 401 and a malformed request 400, before this code runs. The work is
 * done by handleComplianceWebhook (services/shop-lifecycle.server.js), which
 * also decides the status code. The log line names only the topic, shop,
 * webhook ID and outcome, never the customer details in the payload.
 *
 * Subscribed through `compliance_topics` in
 * shopify.app.konvert-speed-booster.toml.
 */
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleComplianceWebhook } from "../services/shop-lifecycle.server";

export const action = async ({ request }) => {
  const { shop, topic, payload, webhookId } =
    await authenticate.webhook(request);

  const { status, action } = await handleComplianceWebhook(db, {
    topic,
    shop,
    payload,
  });
  console.log(`Compliance webhook ${topic} ${webhookId} for ${shop}: ${action}`);

  return new Response(null, { status });
};
