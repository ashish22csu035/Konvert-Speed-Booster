/**
 * @file A shop's lifecycle with the app: install, uninstall, and the privacy
 * compliance webhooks that Shopify requires every App Store app to handle.
 *
 * Called by:
 * - the afterAuth hook in shopify.server.js (install and reinstall),
 * - routes/webhooks.app.uninstalled.jsx,
 * - routes/webhooks.compliance.jsx (customers/data_request,
 *   customers/redact, shop/redact).
 * The routes verify the webhook's HMAC signature with authenticate.webhook
 * before calling anything here.
 *
 * Every function is idempotent: Shopify may deliver the same webhook more than
 * once, and repeating a call leaves the database in the same state.
 *
 * Data policy (also in the README):
 * - On uninstall, sessions (access tokens) are deleted at once. Settings and
 *   audit history are kept, so a quick reinstall loses nothing.
 * - Shopify sends shop/redact 48 hours after uninstall. All of the shop's
 *   data is then deleted: sessions, the Shop row and, by cascade, its audits
 *   and settings.
 * - The app stores no customer data, so customer requests need no data
 *   changes; they are acknowledged and logged without personal details.
 */
import { resetSyncState, getShopSettings, isSynced } from "./shop-settings.server.js";
import { syncStorefrontConfig } from "./storefront-config.server.js";

/**
 * Records that the shop installed (or reinstalled) the app. Creates the Shop
 * row if needed; a shop marked UNINSTALLED becomes INSTALLED again with a new
 * install date. A shop that is already INSTALLED is left unchanged.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {Date} [now]
 * @returns {Promise<void>}
 */
export async function markShopInstalled(db, shopDomain, now = new Date()) {
  await db.shop.upsert({
    where: { domain: shopDomain },
    update: {},
    create: { domain: shopDomain, status: "INSTALLED", installedAt: now },
  });
  await db.shop.updateMany({
    where: { domain: shopDomain, status: "UNINSTALLED" },
    data: { status: "INSTALLED", installedAt: now, uninstalledAt: null },
  });
}

/**
 * Runs after Shopify authentication creates a new offline session, which
 * happens on install and reinstall. Marks the shop installed and, because
 * Shopify deleted the storefront settings copy at uninstall, writes it again
 * if the shop already has settings.
 *
 * Never throws: a failure here must not block the merchant from opening the
 * app. Problems are logged, and the Settings page retries the sync.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {{ graphql: Function }} options.admin Admin API client for the shop.
 * @param {string} options.shopDomain From the new session.
 * @returns {Promise<void>}
 */
export async function handleShopAuthenticated({ db, admin, shopDomain }) {
  try {
    await markShopInstalled(db, shopDomain);

    const hasSettings = await db.shopSettings.count({
      where: { shop: { domain: shopDomain } },
    });
    if (hasSettings === 0) return;

    const settings = await getShopSettings(db, shopDomain);
    if (!isSynced(settings)) {
      await syncStorefrontConfig({ admin, db, settings });
    }
  } catch (error) {
    if (error instanceof Response) throw error;
    console.error(`afterAuth bookkeeping failed: ${error?.name}`);
  }
}

/**
 * Handles app/uninstalled: deletes the shop's sessions, marks it UNINSTALLED
 * and forgets the storefront sync state (Shopify removes app-data metafields
 * with the app). Keeps settings and audits until shop/redact, but deletes a
 * saved storefront password at once: a credential is not kept for a store
 * that no longer uses the app.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain The verified webhook's shop.
 * @param {Date} [now]
 * @returns {Promise<void>}
 */
export async function handleAppUninstalled(db, shopDomain, now = new Date()) {
  await db.session.deleteMany({ where: { shop: shopDomain } });
  await db.shop.updateMany({
    where: { domain: shopDomain, status: "INSTALLED" },
    data: { status: "UNINSTALLED", uninstalledAt: now },
  });
  await resetSyncState(db, shopDomain);
  await db.storefrontAccess.deleteMany({ where: { shop: { domain: shopDomain } } });
}

/**
 * Deletes everything the app stores about one shop: its sessions and its Shop
 * row, which removes its audits and settings by cascade. Deleting a shop that
 * has no data is not an error.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @returns {Promise<{ sessions: number, shops: number }>} Rows deleted.
 */
export async function redactShop(db, shopDomain) {
  const [sessions, shops] = await db.$transaction([
    db.session.deleteMany({ where: { shop: shopDomain } }),
    db.shop.deleteMany({ where: { domain: shopDomain } }),
  ]);
  return { sessions: sessions.count, shops: shops.count };
}

// "SHOP_REDACT", "shop/redact" and "shop.redact" all become "SHOP_REDACT".
const normaliseTopic = (topic) =>
  String(topic ?? "").toUpperCase().replace(/[/.]/g, "_");

/**
 * Handles the three mandatory privacy compliance webhooks.
 *
 * The shop is taken from the signed payload's `shop_domain` and must match the
 * shop header that authenticate.webhook verified. The HMAC covers the body but
 * not the headers, so requiring both to agree means a delivery for one shop
 * can never delete another shop's data.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ topic: string, shop: string, payload: object }} webhook From
 *   authenticate.webhook.
 * @returns {Promise<{ status: number, action: string }>} The HTTP status to
 *   answer with (200 for every handled delivery, 400 for a payload whose shop
 *   does not match) and what was done, for the log.
 */
export async function handleComplianceWebhook(db, { topic, shop, payload }) {
  const payloadShop = payload?.shop_domain;
  if (!payloadShop || payloadShop !== shop) {
    return { status: 400, action: "rejected: shop mismatch" };
  }

  switch (normaliseTopic(topic)) {
    case "CUSTOMERS_DATA_REQUEST":
      // No customer data is stored, so there is nothing to report.
      return { status: 200, action: "no customer data stored" };
    case "CUSTOMERS_REDACT":
      // No customer data is stored, so there is nothing to delete.
      return { status: 200, action: "no customer data stored" };
    case "SHOP_REDACT": {
      const deleted = await redactShop(db, shop);
      return {
        status: 200,
        action: `deleted ${deleted.shops} shop row(s) and ${deleted.sessions} session(s)`,
      };
    }
    default:
      // Acknowledged so that Shopify does not keep retrying a topic this
      // endpoint was not meant to receive.
      return { status: 200, action: "ignored: unexpected topic" };
  }
}
