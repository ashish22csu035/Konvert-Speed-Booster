/**
 * @file Server-only settings read from the environment. Settings are read on
 * each call rather than once at startup, so tests can change the environment
 * and see the effect.
 *
 * Shopify's own variables are read in shopify.server.js, not here.
 */

/**
 * The Google PageSpeed Insights API key (PAGESPEED_API_KEY).
 *
 * Read by the audit worker (jobs/handlers.server.js) when each audit job
 * runs, so the key never passes through Redis; routes/app.audits.jsx sends
 * the browser only whether a key exists. Never send the key itself to the browser.
 *
 * @returns {string} The trimmed key, or "" when it is not set. A missing key
 *   becomes a CONFIGURATION_ERROR audit failure in pagespeed.server.js.
 */
export function getPageSpeedApiKey() {
  return process.env.PAGESPEED_API_KEY?.trim() || "";
}

/**
 * The key that encrypts saved storefront passwords
 * (STOREFRONT_CREDENTIALS_KEY): 32 random bytes, written as base64 (44
 * characters) or hex (64 characters). Generate one with
 * `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
 *
 * Used only by storefront-access.server.js. Never send it to the browser or
 * log it. Changing it makes saved passwords unreadable (they must be
 * entered again); it does not expose them.
 *
 * @returns {Buffer | null} The 32-byte key, or null when it is missing or
 *   not exactly 32 bytes, in which case saving passwords is unavailable.
 */
export function getCredentialsKey() {
  const raw = process.env.STOREFRONT_CREDENTIALS_KEY?.trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return key.length === 32 ? key : null;
}

/**
 * The key for the Chrome UX Report API (T-14): CRUX_API_KEY, or the
 * PageSpeed key when its Google Cloud project also has that API enabled.
 * Read by the worker only; never sent to the browser.
 *
 * @returns {string} Empty when neither is set.
 */
export function getCruxApiKey() {
  return process.env.CRUX_API_KEY?.trim() || getPageSpeedApiKey();
}
