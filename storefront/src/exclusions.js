/**
 * @file Merchant exclusions: URL fragments entered in Settings (validated by
 * app/services/shop-settings.server.js). An excluded resource is never
 * changed by any optimization. Shared by the runtime core and rules.js.
 */

/**
 * Whether a merchant exclusion covers this URL. Compared without case and
 * without a leading http(s)://.
 *
 * @param {string} url Normalised resource URL.
 * @param {string[]} exclusions
 * @returns {string | null} The matching entry.
 */
export function matchExclusion(url, exclusions) {
  const target = String(url || "").toLowerCase();
  for (const entry of exclusions || []) {
    const fragment = String(entry).trim().toLowerCase().replace(/^https?:\/\//, "");
    if (fragment && target.indexOf(fragment) !== -1) return entry;
  }
  return null;
}
