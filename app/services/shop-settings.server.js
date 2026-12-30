/**
 * @file Storefront settings for one shop (the ShopSettings table): validating
 * what the merchant submits, reading and saving it, recording whether the
 * storefront copy in Shopify is up to date, and building that public copy.
 *
 * Used by routes/app.settings.jsx and by storefront-config.server.js (sync)
 * and shop-lifecycle.server.js (reinstall). Every function takes the shop
 * domain from the verified session, never an ID supplied by the browser.
 * `db` is passed in so that tests can use their own database.
 *
 * Versioning: `configVersion` goes up by one each time a save changes
 * something. `syncedVersion` is the version last written to Shopify, so
 * `syncedVersion === configVersion` means the storefront has the latest
 * settings.
 */
import { findOrCreateShop } from "./audit-store.server.js";
import { CONFIG_SCHEMA } from "../../storefront/src/config.js";

// Limits for the script exclusion list. The list is published to the
// storefront, so it is kept short and restricted to characters that can
// appear in a URL. Quotes, spaces and < > are refused, so an entry can never
// break out of the inline JSON that the theme app extension prints.
// Defined in settings/exclusions.js, so the Settings page checks entries
// with the same rule; re-exported here for existing callers.
import {
  EXCLUSION_PATTERN,
  MAX_EXCLUDED_SCRIPTS,
  MAX_EXCLUDED_SCRIPT_LENGTH,
} from "../settings/exclusions.js";

export { MAX_EXCLUDED_SCRIPTS, MAX_EXCLUDED_SCRIPT_LENGTH };

// Version of the storefront config format, defined once in
// storefront/src/config.js. The runtime refuses formats it does not know, so
// a future change cannot be misread by an old runtime. Schema 2 added
// `features`; the runtime still accepts schema 1 (all features off).
export const STOREFRONT_CONFIG_SCHEMA = CONFIG_SCHEMA;

// Optional optimizations: settings field → storefront `features` name.
export const FEATURE_FIELDS = {
  lazyEmbedsEnabled: "lazyEmbeds",
  prefetchEnabled: "prefetch",
};

// Real-user monitoring (T-29): off by default; when on, the percentage of
// page views that load the measuring script (settings/rum.js).
import { RUM_SAMPLE_RATES } from "../settings/rum.js";

export { RUM_SAMPLE_RATES };

const UNIQUE_CONSTRAINT_ERROR = "P2002";

/**
 * Checks and normalises the settings form.
 *
 * @param {{ optimizationEnabled?: unknown, excludedScripts?: unknown,
 *   lazyEmbedsEnabled?: unknown, prefetchEnabled?: unknown }} input
 *   Raw form values: `optimizationEnabled` must be "true" or "false";
 *   `excludedScripts` is text with one entry per line. The feature fields
 *   (FEATURE_FIELDS) are "true" or "false", and off when absent.
 * @returns {{ value: { optimizationEnabled: boolean, excludedScripts: string[],
 *   lazyEmbedsEnabled: boolean, prefetchEnabled: boolean } }
 *   | { errors: Record<string, string> }} Entries are trimmed, blank lines
 *   dropped and duplicates removed. `errors` holds a merchant-facing message
 *   per field.
 */
export function validateSettingsInput(input) {
  const errors = {};

  let optimizationEnabled;
  if (input?.optimizationEnabled === "true") optimizationEnabled = true;
  else if (input?.optimizationEnabled === "false") optimizationEnabled = false;
  else errors.optimizationEnabled = "Choose whether optimizations are on or off.";

  const features = {};
  for (const field of Object.keys(FEATURE_FIELDS)) {
    const raw = input?.[field];
    if (raw === undefined || raw === null || raw === "false") features[field] = false;
    else if (raw === "true") features[field] = true;
    else errors[field] = "Choose whether this optimization is on or off.";
  }

  let rumEnabled = false;
  if (input?.rumEnabled === "true") rumEnabled = true;
  else if (input?.rumEnabled !== undefined && input?.rumEnabled !== null && input?.rumEnabled !== "false") {
    errors.rumEnabled = "Choose whether real-user monitoring is on or off.";
  }
  let rumSampleRate;
  if (input?.rumSampleRate !== undefined && input?.rumSampleRate !== null && input?.rumSampleRate !== "") {
    rumSampleRate = Number(input.rumSampleRate);
    if (!RUM_SAMPLE_RATES.includes(rumSampleRate)) errors.rumSampleRate = "Choose a sample rate from the list.";
  }

  const text = input?.excludedScripts ?? "";
  if (typeof text !== "string") {
    errors.excludedScripts = "Enter one script per line.";
  }
  const excludedScripts = [
    ...new Set(
      String(text)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];

  if (!errors.excludedScripts) {
    const tooLong = excludedScripts.find(
      (entry) => entry.length > MAX_EXCLUDED_SCRIPT_LENGTH,
    );
    const invalid = excludedScripts.find(
      (entry) => !EXCLUSION_PATTERN.test(entry),
    );
    if (excludedScripts.length > MAX_EXCLUDED_SCRIPTS) {
      errors.excludedScripts = `Enter at most ${MAX_EXCLUDED_SCRIPTS} scripts.`;
    } else if (tooLong) {
      errors.excludedScripts = `Each entry must be at most ${MAX_EXCLUDED_SCRIPT_LENGTH} characters.`;
    } else if (invalid) {
      errors.excludedScripts = `"${invalid.slice(0, 60)}" is not valid. Enter part of a script's URL, such as cdn.example.com/widget.js, without spaces or quotes.`;
    }
  }

  return Object.keys(errors).length > 0
    ? { errors }
    : {
        value: {
          optimizationEnabled,
          excludedScripts,
          ...features,
          rumEnabled,
          ...(rumSampleRate !== undefined && { rumSampleRate }),
        },
      };
}

/**
 * The shop's settings, created with safe defaults (optimizations off, no
 * exclusions) the first time they are needed. Creates the Shop row too if the
 * shop has none yet.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<object>} The ShopSettings record, including `shop`.
 */
export async function getShopSettings(db, shopDomain) {
  const shop = await findOrCreateShop(db, shopDomain);
  const include = { shop: true };

  const existing = await db.shopSettings.findUnique({
    where: { shopId: shop.id },
    include,
  });
  if (existing) return existing;

  try {
    return await db.shopSettings.create({
      data: { shopId: shop.id, excludedScripts: [] },
      include,
    });
  } catch (error) {
    // Two first requests can both try to create the row; `shopId` is unique,
    // so the one that loses reads the row the other one created.
    if (error.code !== UNIQUE_CONSTRAINT_ERROR) throw error;
    return db.shopSettings.findUniqueOrThrow({
      where: { shopId: shop.id },
      include,
    });
  }
}

/**
 * Saves validated settings for the shop. When nothing changed, nothing is
 * written and the version stays the same, so no new sync is needed.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ optimizationEnabled: boolean, excludedScripts: string[],
 *   lazyEmbedsEnabled?: boolean, prefetchEnabled?: boolean }} value
 *   The `value` returned by validateSettingsInput. Missing feature fields
 *   keep their saved value.
 * @returns {Promise<{ settings: object, changed: boolean }>}
 */
export async function saveShopSettings(db, shopDomain, value) {
  const current = await getShopSettings(db, shopDomain);
  const features = {};
  for (const field of Object.keys(FEATURE_FIELDS)) {
    features[field] =
      typeof value[field] === "boolean" ? value[field] : current[field] === true;
  }
  const rumEnabled = typeof value.rumEnabled === "boolean" ? value.rumEnabled : current.rumEnabled === true;
  const rumSampleRate = Number.isInteger(value.rumSampleRate) ? value.rumSampleRate : current.rumSampleRate;
  const changed =
    current.optimizationEnabled !== value.optimizationEnabled ||
    (current.rumEnabled === true) !== rumEnabled ||
    current.rumSampleRate !== rumSampleRate ||
    JSON.stringify(current.excludedScripts) !==
      JSON.stringify(value.excludedScripts) ||
    Object.keys(FEATURE_FIELDS).some(
      (field) => (current[field] === true) !== features[field],
    );

  if (!changed) return { settings: current, changed };

  const settings = await db.shopSettings.update({
    where: { id: current.id },
    data: {
      optimizationEnabled: value.optimizationEnabled,
      excludedScripts: value.excludedScripts,
      ...features,
      rumEnabled,
      rumSampleRate,
      configVersion: { increment: 1 },
    },
    include: { shop: true },
  });
  return { settings, changed };
}

/**
 * Records the outcome of writing a settings version to Shopify.
 *
 * A success only counts if it is not older than what is already recorded, so
 * a slow, earlier sync finishing late cannot mark newer settings as synced.
 * A failure is only recorded while its version is still the latest one.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} settingsId ShopSettings.id
 * @param {{ version: number, error?: string | null }} result `error` is a
 *   merchant-safe message, or empty on success.
 * @returns {Promise<void>}
 */
export async function recordSyncResult(db, settingsId, { version, error }) {
  if (error) {
    await db.shopSettings.updateMany({
      where: { id: settingsId, configVersion: version },
      data: { syncError: error.slice(0, 500) },
    });
    return;
  }

  await db.shopSettings.updateMany({
    where: {
      id: settingsId,
      OR: [{ syncedVersion: null }, { syncedVersion: { lte: version } }],
    },
    data: { syncedVersion: version, syncedAt: new Date(), syncError: null },
  });
}

/**
 * Forgets that the storefront copy exists, so the next sync writes it again.
 * Used on uninstall: Shopify removes app-data metafields with the app.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @returns {Promise<void>}
 */
export async function resetSyncState(db, shopDomain) {
  await db.shopSettings.updateMany({
    where: { shop: { domain: shopDomain } },
    data: { syncedVersion: null, syncedAt: null, syncError: null },
  });
}

/** Whether the storefront copy matches the saved settings. */
export const isSynced = (settings) =>
  settings.syncedVersion === settings.configVersion;

/**
 * The public part of the settings that is published to the storefront.
 * Everything in it can be read by anyone who visits the store, so it holds
 * only what the runtime needs: no IDs, domains, tokens or timestamps.
 *
 * @param {object} settings A ShopSettings record.
 * @returns {{ schema: number, enabled: boolean, version: number,
 *   excludedScripts: string[], features: { lazyEmbeds: boolean,
 *   prefetch: boolean }, rum: { enabled: boolean, sampleRate: number } }}
 *   Features and RUM are published as saved; the runtime ignores them while
 *   `enabled` is false.
 */
export function toStorefrontConfig(settings) {
  return {
    schema: STOREFRONT_CONFIG_SCHEMA,
    enabled: settings.optimizationEnabled === true,
    version: settings.configVersion,
    excludedScripts: Array.isArray(settings.excludedScripts)
      ? settings.excludedScripts
      : [],
    features: Object.fromEntries(
      Object.entries(FEATURE_FIELDS).map(([field, name]) => [
        name,
        settings[field] === true,
      ]),
    ),
    rum: {
      enabled: settings.rumEnabled === true,
      sampleRate: RUM_SAMPLE_RATES.includes(settings.rumSampleRate) ? settings.rumSampleRate : 10,
    },
  };
}
