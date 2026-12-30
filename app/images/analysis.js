/**
 * @file Read-only image analysis for the Image Optimizer page (T-32, option
 * A in docs/phase4/T-32-image-optimizer-design.md). Pure and browser-safe.
 *
 * Combines Lighthouse's image-delivery list from the latest audit with the
 * image findings of the latest resource scan. Nothing is estimated beyond
 * what Lighthouse reported, and nothing is ever changed.
 */
import { RULES as STOREFRONT_RULES } from "../../storefront/src/rules.js";

const SCAN_IMAGE_RULES = ["oversized-image", "lazy-offscreen-image", "eager-first-screen-image"];

const reasonToRule = new Map(
  STOREFRONT_RULES.filter((rule) => SCAN_IMAGE_RULES.includes(rule.id)).map((rule) => [rule.reason, rule.id]),
);

/**
 * Whether an image URL is served by Shopify's CDN for this store (fixable
 * through the theme's image sizes) rather than by another host.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isShopifyCdn(url) {
  try {
    const { hostname, pathname } = new URL(url, "https://placeholder.invalid");
    return hostname === "cdn.shopify.com" || pathname.startsWith("/cdn/shop/");
  } catch {
    return false;
  }
}

/**
 * @param {{ report?: object } | null} audit Latest COMPLETED audit.
 * @param {object[]} scanResources Scan resources with advice (listScanFindings).
 * @returns {{
 *   lighthouse: { url, totalBytes, wastedBytes, reasons: string[], shopifyCdn: boolean }[],
 *   lighthouseWastedBytes: number | null,
 *   scan: { ruleId: string, url: string, recommendation: string }[],
 * }} `lighthouseWastedBytes` is the sum of Lighthouse's own per-image
 *   estimates, or null when it listed none.
 */
export function analyseImages(audit, scanResources = []) {
  const lighthouse = (audit?.report?.insights?.images ?? []).map((image) => ({
    ...image,
    shopifyCdn: isShopifyCdn(image.url),
  }));
  const withEstimate = lighthouse.filter((image) => typeof image.wastedBytes === "number");

  return {
    lighthouse,
    lighthouseWastedBytes:
      withEstimate.length > 0 ? withEstimate.reduce((sum, image) => sum + image.wastedBytes, 0) : null,
    scan: scanResources
      .filter((resource) => reasonToRule.has(resource.reason))
      .map((resource) => ({
        ruleId: reasonToRule.get(resource.reason),
        url: resource.url,
        recommendation: resource.recommendation,
      })),
  };
}
