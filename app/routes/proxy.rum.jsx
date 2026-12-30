/**
 * @file Receives real-user monitoring reports (T-29) at /proxy/rum.
 *
 * Storefront visitors' browsers post to /apps/konvert/rum on the store's own
 * domain; Shopify's App Proxy ([app_proxy] in the app config) forwards the
 * request here with a signature over its query string. Order of checks:
 * 1. authenticate.public.appProxy verifies the signature (400 otherwise),
 *    so the `shop` parameter is Shopify's, never a value a visitor chose.
 * 2. Method and body size.
 * 3. Rate limit per shop (429).
 * 4. Payload validation (app/rum/payload.js; 400).
 * 5. Saved only for installed shops with the setting on (204 either way,
 *    so the response does not reveal a shop's settings).
 *
 * The response is always empty: the storefront ignores it.
 */
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { handleRumReport } from "../rum/handle-report.server";
import { getRumRateLimiter } from "../rum/rate-limiter.server";

export const action = ({ request }) =>
  handleRumReport({
    request,
    verify: (req) => authenticate.public.appProxy(req),
    db,
    limiter: getRumRateLimiter(),
  });

// Reports are POST only.
export const loader = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
