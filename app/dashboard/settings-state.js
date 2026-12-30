/**
 * @file Browser-safe copy of the "storefront has the latest settings" rule
 * (isSynced in services/shop-settings.server.js, which the browser cannot
 * import).
 */

/**
 * @param {{ configVersion: number, syncedVersion: number | null }} settings
 * @returns {boolean}
 */
export const isSyncedSettings = (settings) => settings.syncedVersion === settings.configVersion;
