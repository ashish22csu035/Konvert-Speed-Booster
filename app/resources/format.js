/**
 * @file Display helpers for the Resources page (routes/app.resources.jsx).
 * Pure functions with no server imports, so they run in the browser and in
 * unit tests. Missing measurements are shown as "Unavailable", never as 0 or
 * an estimate.
 */

export const UNAVAILABLE = "Unavailable";

export const RISK_LABELS = {
  critical: { label: "Critical: never changed", tone: "critical" },
  "safe-candidate": { label: "Safe candidate", tone: "success" },
  investigate: { label: "Needs investigation", tone: "warning" },
  unknown: { label: "Unknown: observe only", tone: "neutral" },
};

export const PARTY_LABELS = { first: "First-party", shopify: "Shopify", third: "Third-party" };

export const KIND_LABELS = {
  script: "Script",
  stylesheet: "Stylesheet",
  image: "Image",
  font: "Font",
  iframe: "Iframe",
  video: "Video",
  request: "Request",
  other: "Other",
};

export const OUTCOME_LABELS = {
  excluded: "Excluded by you",
  protected: "Protected",
  eligible: "Optimized automatically",
  available: "Can be optimized (setting off)",
  recommendation: "Recommendation",
  observe: "Observe only",
};

export const SOURCE_LABELS = { SERVER: "Server scan", BROWSER_REPORT: "Browser report" };

/** "12.3 KB" style size, or Unavailable. */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return UNAVAILABLE;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** "340 ms" style duration, or Unavailable. */
export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return UNAVAILABLE;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/**
 * A short form of a resource URL for tables: the host and the file name,
 * with the middle of long paths left out.
 *
 * @param {string} url
 * @returns {string}
 */
export function shortUrl(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const file = parts.at(-1) ?? "";
    const path = parts.length > 1 ? `/…/${file}` : `/${file}`;
    const short = `${parsed.hostname}${path}`;
    return short.length > 70 ? `${short.slice(0, 67)}…` : short;
  } catch {
    return String(url).slice(0, 70);
  }
}
