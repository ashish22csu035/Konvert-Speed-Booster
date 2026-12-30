/**
 * @file Rules for the merchant's excluded resources, shared by the Settings
 * page (checks an entry as it is added) and shop-settings.server.js (checks
 * the whole list on save). Browser-safe: no server imports.
 *
 * The list is published to the storefront, so entries are short and limited
 * to characters that can appear in a URL. Quotes, spaces and < > are refused,
 * so an entry can never break out of the inline JSON that the theme app
 * extension prints.
 */
import { CATEGORIES } from "../../storefront/src/vendors.js";

export const MAX_EXCLUDED_SCRIPTS = 50;
export const MAX_EXCLUDED_SCRIPT_LENGTH = 200;
export const EXCLUSION_PATTERN = /^[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/;

/**
 * Checks one entry.
 *
 * @param {string} entry Already trimmed.
 * @returns {string | null} A merchant-facing error, or null when valid.
 */
export function exclusionError(entry) {
  if (!entry) return "Enter part of a file's address, such as cdn.example.com/widget.js.";
  if (entry.length > MAX_EXCLUDED_SCRIPT_LENGTH) {
    return `Each entry must be at most ${MAX_EXCLUDED_SCRIPT_LENGTH} characters.`;
  }
  if (!EXCLUSION_PATTERN.test(entry)) {
    return `"${entry.slice(0, 60)}" is not valid. Enter part of a file's address, such as cdn.example.com/widget.js, without spaces or quotes.`;
  }
  return null;
}

/**
 * Resources the storefront runtime always protects, whatever the merchant
 * lists: the categories marked critical in storefront/src/vendors.js, plus
 * the fixed rules of storefront/src/classify.js (theme scripts, the store's
 * own stylesheets and Konvert's own files). Shown read-only in Settings.
 */
export const PROTECTED_RESOURCES = [
  ...Object.values(CATEGORIES)
    .filter((category) => category.critical)
    .map((category) => category.label),
  "Theme scripts",
  "Your store's stylesheets",
  "Konvert's own files",
];
