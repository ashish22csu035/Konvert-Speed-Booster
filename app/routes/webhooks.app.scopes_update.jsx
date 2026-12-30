/**
 * @file Receives Shopify's `app/scopes_update` webhook (POST
 * /webhooks/app/scopes_update), sent when the permissions granted to the app
 * change.
 *
 * authenticate.webhook verifies the HMAC signature first: an invalid signature
 * gets 401 and a malformed request 400, before this code runs. The shop's
 * offline session then gets the newly granted scope list (`payload.current`),
 * which is the app's record of what it may access. Nothing is done when the
 * shop has no session, or when the payload has no scope list, so a repeated
 * or unexpected delivery cannot fail. Returns an empty 200 response.
 *
 * Subscribed in shopify.app.konvert-speed-booster.toml.
 */
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const action = async ({ request }) => {
  const { payload, session, topic, shop } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);
  const current = payload?.current;

  if (session && Array.isArray(current)) {
    await db.session.update({
      where: {
        id: session.id,
      },
      data: {
        scope: current.toString(),
      },
    });
  }

  return new Response();
};
