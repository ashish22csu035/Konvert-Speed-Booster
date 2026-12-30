/**
 * @file Publishes a shop's storefront settings to Shopify, where the theme app
 * extension can read them without calling our server.
 *
 * Mechanism: an app-data metafield, owned by the app's installation on the
 * shop (the AppInstallation object). Shopify hides these from the admin and
 * deletes them when the app is uninstalled; the app reads them in Liquid
 * through the `app` object:
 *   {{ app.metafields.konvert_speed_booster.storefront_config.value | json }}
 * (extensions/speed-booster/blocks/speed-booster-embed.liquid prints it).
 * See https://shopify.dev/docs/apps/build/custom-data/ownership.
 *
 * Writing needs no access scope. Only toStorefrontConfig's public subset is
 * written: never tokens, IDs or another shop's data.
 *
 * Used by routes/app.settings.jsx (after a save, on "Retry", and when the page
 * finds the copy out of date) and by shop-lifecycle.server.js (reinstall).
 * The outcome is stored with recordSyncResult (shop-settings.server.js).
 */
import { recordSyncResult, toStorefrontConfig } from "./shop-settings.server.js";

// Must match the Liquid in the theme app extension's app embed block.
export const CONFIG_NAMESPACE = "konvert_speed_booster";
export const CONFIG_KEY = "storefront_config";

const SYNC_FAILED =
  "Your settings were saved, but they could not be sent to your storefront yet. Try again.";

export const CURRENT_INSTALLATION_QUERY = `#graphql
  query KonvertCurrentAppInstallation {
    currentAppInstallation {
      id
    }
  }`;

export const SET_CONFIG_MUTATION = `#graphql
  mutation KonvertSetStorefrontConfig($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
      }
      userErrors {
        field
        message
        code
      }
    }
  }`;

// The library's GraphQL client throws on transport and GraphQL errors; this
// turns any outcome into the parsed JSON body or an Error.
async function runGraphql(admin, query, variables) {
  // `tries: 2` retries once on network failures and throttling.
  const response = await admin.graphql(query, { variables, tries: 2 });
  const body = await response.json();
  if (body.errors?.length) {
    throw new Error(`GraphQL errors: ${body.errors.length}`);
  }
  return body.data;
}

/**
 * Writes the shop's current public settings to its app-data metafield and
 * records the result on the settings row.
 *
 * Never throws for a failed sync: the error is logged (without its details),
 * stored as a merchant-safe message and returned. A thrown Response, which is
 * how the Shopify library asks for re-authentication, is passed on.
 *
 * @param {object} options
 * @param {{ graphql: Function }} options.admin The Admin API client from
 *   authenticate.admin (or the afterAuth hook) for this same shop.
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {object} options.settings The shop's ShopSettings record.
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function syncStorefrontConfig({ admin, db, settings }) {
  const config = toStorefrontConfig(settings);

  try {
    const installation = await runGraphql(admin, CURRENT_INSTALLATION_QUERY);
    const ownerId = installation?.currentAppInstallation?.id;
    if (!ownerId) throw new Error("No app installation ID returned");

    const result = await runGraphql(admin, SET_CONFIG_MUTATION, {
      metafields: [
        {
          ownerId,
          namespace: CONFIG_NAMESPACE,
          key: CONFIG_KEY,
          type: "json",
          value: JSON.stringify(config),
        },
      ],
    });
    const userErrors = result?.metafieldsSet?.userErrors ?? [];
    if (userErrors.length > 0) {
      throw new Error(
        `metafieldsSet userErrors: ${userErrors.map((e) => e.code).join(",")}`,
      );
    }
  } catch (error) {
    if (error instanceof Response) throw error;
    // Only the error's type and our own short summary are logged: Shopify's
    // responses can echo request details.
    console.error(
      `Storefront config sync failed for settings ${settings.id} version ${config.version}: ${error?.name}: ${String(error?.message).slice(0, 120)}`,
    );
    await recordSyncResult(db, settings.id, {
      version: config.version,
      error: SYNC_FAILED,
    });
    return { ok: false, error: SYNC_FAILED };
  }

  await recordSyncResult(db, settings.id, { version: config.version });
  return { ok: true };
}
