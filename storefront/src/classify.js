/**
 * @file Resource classification (T-21): vendor, category, first or third
 * party, optimization risk and confidence, with a plain-language reason.
 *
 * Shared by the storefront runtime (live inventory) and the server (stored
 * inventory), so a resource gets the same label wherever it is seen. Pure
 * functions: no DOM, network or storage.
 *
 * Risk levels describe how dangerous an AUTOMATIC change would be:
 * - "critical": never optimized automatically (cart, checkout, payment,
 *   consent, customer accounts, Shopify core, product functionality, theme
 *   scripts and first-party stylesheets, and Konvert itself);
 * - "safe-candidate": a verified, implemented optimization exists for this
 *   kind of resource (rules.js still checks every case);
 * - "investigate": a known vendor in a non-critical category, but no
 *   automatic optimization has been verified for it;
 * - "unknown": vendor not recognised, so it is only observed.
 *
 * A familiar name in a URL proves nothing: vendors match by host only
 * (vendors.js), and only rules.js can make something eligible for a change.
 */
import { hostMatches } from "./urls.js";
import { videoEmbedVendor } from "./video-hosts.js";
import {
  CATEGORIES,
  SHOPIFY_HOSTS,
  SHOPIFY_PATHS,
  STORE_PATHS,
  VENDORS,
} from "./vendors.js";

export const RESOURCE_KINDS = ["script", "stylesheet", "image", "font", "iframe", "video", "request", "other"];
export const RISK_LEVELS = ["critical", "investigate", "safe-candidate", "unknown"];
export const PARTIES = ["first", "shopify", "third"];

// assets/ holds the theme's files; compiled_assets/ holds the scripts and
// styles Shopify builds from the theme's {% javascript %} / {% stylesheet %} tags.
const THEME_ASSET = /^\/(cdn\/)?shop\/t\/\d+\/(compiled_)?assets\/|^\/s\/files\/[^?]*\/t\/\d+\/(compiled_)?assets\//;
const STORE_FILES = /^\/(cdn\/)?shop\/(files|products|collections|articles|pages|videos)\/|^\/s\/files\//;
const APP_EXTENSION = /^\/(cdn\/)?extensions\//;
const SELF_FILE = /\/konvert-speed-booster\.js$/;
const KIND_CATEGORY = { image: "images", font: "fonts", video: "video" };

function result(fields) {
  const category = CATEGORIES[fields.category] ? fields.category : "unknown";
  return {
    vendor: fields.vendor,
    vendorId: fields.vendorId,
    category,
    categoryLabel: CATEGORIES[category].label,
    party: fields.party,
    confidence: fields.confidence,
    reason: fields.reason,
  };
}

function matchShopifyPath(path) {
  for (const rule of SHOPIFY_PATHS) {
    if (path.indexOf(rule.prefix) === 0) return rule;
  }
  return null;
}

// Files on the store's own domain or on cdn.shopify.com.
function classifyShopifyHosted(resource, onStoreHost) {
  const path = resource.path;

  if (APP_EXTENSION.test(path)) {
    if (SELF_FILE.test(path)) {
      return result({ vendor: "Konvert Speed Booster", vendorId: "konvert", category: "app", party: "third", confidence: 95, reason: "The Konvert runtime itself, loaded by its app embed." });
    }
    return result({ vendor: "Shopify app extension", vendorId: "app-extension", category: KIND_CATEGORY[resource.kind] || "app", party: "third", confidence: 80, reason: "Served from Shopify's app extension path: code or media added by an installed app." });
  }
  if (THEME_ASSET.test(path)) {
    return result({ vendor: "Theme", vendorId: "theme", category: KIND_CATEGORY[resource.kind] || "theme", party: "first", confidence: 90, reason: "Served from the theme's assets folder." });
  }
  if (STORE_FILES.test(path)) {
    return result({ vendor: "Store files", vendorId: "store-files", category: KIND_CATEGORY[resource.kind] || "unknown", party: "first", confidence: 85, reason: "Served from the store's uploaded files." });
  }

  const shopifyPath = matchShopifyPath(onStoreHost ? path.replace(/^\/cdn(?=\/)/, "") : path);
  if (shopifyPath) {
    return result({ vendor: shopifyPath.vendor, vendorId: "shopify", category: shopifyPath.category, party: "shopify", confidence: 95, reason: `Shopify platform path (${shopifyPath.prefix}).` });
  }

  if (onStoreHost) {
    for (const rule of STORE_PATHS) {
      if (rule.pattern.test(path)) {
        return result({ vendor: rule.vendor, vendorId: "shopify", category: rule.category, party: "first", confidence: 90, reason: "A Shopify storefront endpoint on the store's own domain." });
      }
    }
    return result({ vendor: "This store", vendorId: null, category: KIND_CATEGORY[resource.kind] || "unknown", party: "first", confidence: 50, reason: "Served from the store's own domain, but not from a recognised theme or Shopify path." });
  }

  return result({ vendor: "Shopify", vendorId: "shopify", category: KIND_CATEGORY[resource.kind] || "shopify-core", party: "shopify", confidence: 80, reason: "Served from Shopify's CDN outside a recognised path." });
}

function matchVendor(resource) {
  for (const entry of VENDORS) {
    if (!entry.hosts.some((domain) => hostMatches(resource.host, domain))) continue;
    if (entry.paths && !entry.paths.some((prefix) => resource.path.indexOf(prefix) === 0)) continue;
    return entry;
  }
  return null;
}

/**
 * The risk level for an automatic change. See the file comment.
 */
export function riskFor(resource, classification) {
  if (classification.vendorId === "konvert") return "critical";
  if (CATEGORIES[classification.category].critical) return "critical";
  if (resource.kind === "script" && classification.category === "theme") return "critical";
  if (resource.kind === "stylesheet" && classification.party !== "third") return "critical";
  if (!classification.vendorId) return "unknown";
  if (resource.kind === "iframe" && videoEmbedVendor(resource) !== null) return "safe-candidate";
  return "investigate";
}

/**
 * Classifies one normalised resource.
 *
 * @param {{ url: string, host: string, path: string, kind: string }} resource
 *   From the scanner (normalizeResourceUrl plus `kind`).
 * @param {{ storeHosts: string[] }} context The store's own hosts.
 * @returns {{ vendor: string, vendorId: string | null, category: string,
 *   categoryLabel: string, party: "first" | "shopify" | "third",
 *   risk: string, confidence: number, reason: string }}
 *   Confidence (0-100) says how sure the vendor and category are, not how
 *   safe a change would be.
 */
export function classifyResource(resource, context) {
  const storeHostList = (context && context.storeHosts) || [];
  const onStoreHost = storeHostList.indexOf(resource.host) !== -1;
  let classification;

  if (onStoreHost || resource.host === "cdn.shopify.com") {
    classification = classifyShopifyHosted(resource, onStoreHost);
  } else {
    const vendor = matchVendor(resource);
    if (vendor) {
      classification = result({
        vendor: vendor.vendor,
        vendorId: vendor.id,
        category: vendor.category,
        party: vendor.id === "shopify-fonts" || vendor.id === "shop-pay" ? "shopify" : "third",
        confidence: 90,
        reason: `The host ${resource.host} belongs to ${vendor.vendor}.`,
      });
    } else if (SHOPIFY_HOSTS.some((domain) => hostMatches(resource.host, domain))) {
      classification = result({ vendor: "Shopify", vendorId: "shopify", category: "shopify-core", party: "shopify", confidence: 85, reason: `${resource.host} is a Shopify platform host.` });
    } else {
      classification = result({
        vendor: resource.host,
        vendorId: null,
        category: KIND_CATEGORY[resource.kind] || "unknown",
        party: "third",
        confidence: 30,
        reason: `${resource.host} is not a recognised vendor, so this resource is observed only.`,
      });
    }
  }

  classification.risk = riskFor(resource, classification);
  return classification;
}
