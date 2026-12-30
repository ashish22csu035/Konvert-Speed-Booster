/**
 * @file The normalised resource record shared by both scanners: the
 * storefront scanner (scanner.js, in the visitor's browser) and the server
 * HTML scanner (app/services/storefront-scan.server.js). Pure functions.
 *
 * A record holds only what the inventory needs: the URL without its query,
 * the kind, how it loads, and measurements when the browser exposed them.
 * Unknown values are null, never 0, so missing data is never shown as a
 * measurement.
 */
import { normalizeResourceUrl } from "./urls.js";

const FONT_EXTENSIONS = ["woff2", "woff", "ttf", "otf", "eot"];
const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "ico"];
const VIDEO_EXTENSIONS = ["mp4", "webm", "m3u8", "mov", "ogv"];
const SCRIPT_TYPES = ["", "text/javascript", "application/javascript", "module", "text/ecmascript", "application/ecmascript"];

/** At most this many resources are kept per page. */
export const MAX_RESOURCES = 400;

/**
 * Whether a <script type> value is executable JavaScript (not JSON data,
 * templates or speculation rules).
 */
export function isJavaScriptType(type) {
  return SCRIPT_TYPES.indexOf(String(type || "").trim().toLowerCase()) !== -1;
}

/**
 * How a script loads.
 *
 * @param {{ type?: string, async?: boolean, defer?: boolean, dynamic?: boolean }} attrs
 * @returns {"module" | "async" | "defer" | "dynamic" | "blocking"}
 */
export function scriptLoading(attrs) {
  if (String(attrs.type || "").trim().toLowerCase() === "module") return "module";
  if (attrs.async) return "async";
  if (attrs.defer) return "defer";
  if (attrs.dynamic) return "dynamic";
  return "blocking";
}

/** The resource kind for a URL extension, or null. */
export function kindFromExtension(extension) {
  if (extension === "js" || extension === "mjs") return "script";
  if (extension === "css") return "stylesheet";
  if (FONT_EXTENSIONS.indexOf(extension) !== -1) return "font";
  if (IMAGE_EXTENSIONS.indexOf(extension) !== -1) return "image";
  if (VIDEO_EXTENSIONS.indexOf(extension) !== -1) return "video";
  return null;
}

/**
 * The resource kind for a Resource Timing entry.
 *
 * @param {string} initiatorType PerformanceResourceTiming.initiatorType
 * @param {string} extension
 */
export function kindFromTiming(initiatorType, extension) {
  const byExtension = kindFromExtension(extension);
  switch (initiatorType) {
    case "script":
      return "script";
    case "img":
    case "image":
      return "image";
    case "iframe":
      return "iframe";
    case "video":
      return byExtension === "image" ? "image" : "video";
    case "xmlhttprequest":
    case "fetch":
    case "beacon":
      // Data, whatever the extension: Shopify's /cart.js and /products/x.js
      // endpoints return JSON.
      return "request";
    default:
      return byExtension || "other";
  }
}

/** Image format from the URL extension (the CDN may still serve another). */
export function formatFromExtension(extension) {
  if (!extension) return null;
  if (IMAGE_EXTENSIONS.indexOf(extension) !== -1 || FONT_EXTENSIONS.indexOf(extension) !== -1) {
    return extension === "jpeg" ? "jpg" : extension;
  }
  return null;
}

/**
 * A collection of resources keyed by normalised URL. Adding the same URL
 * again merges the new facts into the existing record.
 */
export function createResourceSet(baseUrl) {
  const byUrl = new Map();
  let dropped = 0;

  return {
    /**
     * @param {unknown} rawUrl Attribute value or timing entry name.
     * @param {string} kind
     * @param {object} [facts] Extra fields (loading, sizes, ...).
     * @returns {object | null} The record, or null if the URL was ignored.
     */
    add(rawUrl, kind, facts) {
      const normalised = normalizeResourceUrl(rawUrl, baseUrl);
      if (!normalised) return null;
      let record = byUrl.get(normalised.url);
      if (!record) {
        if (byUrl.size >= MAX_RESOURCES) {
          dropped += 1;
          return null;
        }
        record = {
          url: normalised.url,
          host: normalised.host,
          path: normalised.path,
          kind,
          format: kind === "image" || kind === "font" ? formatFromExtension(normalised.extension) : null,
          loading: null,
          occurrences: 0,
          sizeBytes: null,
          durationMs: null,
          initiator: null,
        };
        byUrl.set(normalised.url, record);
      } else if (record.kind === "other" && kind !== "other") {
        record.kind = kind;
      }
      record.occurrences += 1;
      if (facts) {
        for (const key of Object.keys(facts)) {
          const value = facts[key];
          if (value === undefined) continue;
          // Keep the first known value; later sightings only fill gaps. A
          // field seen as unknown is still recorded, as null.
          if (record[key] === undefined || (record[key] === null && value !== null)) {
            record[key] = value;
          }
        }
      }
      return record;
    },
    list: () => Array.from(byUrl.values()),
    get dropped() {
      return dropped;
    },
  };
}
