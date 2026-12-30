/**
 * @file Field (real-visitor) metric definitions shared by the Chrome UX
 * Report service (T-14, services/crux.server.js), real-user monitoring
 * (T-29) and the pages that show them. Pure and browser-safe.
 */

/**
 * Metrics with Google's thresholds: a value at or below `good` is good,
 * above `poor` is poor. `api` is the CrUX API name, `rum` the web-vitals
 * name.
 */
export const FIELD_METRICS = [
  { key: "lcp", api: "largest_contentful_paint", rum: "LCP", short: "LCP", label: "Largest Contentful Paint", good: 2500, poor: 4000 },
  { key: "inp", api: "interaction_to_next_paint", rum: "INP", short: "INP", label: "Interaction to Next Paint", good: 200, poor: 500 },
  { key: "cls", api: "cumulative_layout_shift", rum: "CLS", short: "CLS", label: "Cumulative Layout Shift", good: 0.1, poor: 0.25 },
  { key: "fcp", api: "first_contentful_paint", rum: "FCP", short: "FCP", label: "First Contentful Paint", good: 1800, poor: 3000 },
  { key: "ttfb", api: "experimental_time_to_first_byte", rum: "TTFB", short: "TTFB", label: "Time to First Byte", good: 800, poor: 1800 },
];

/** Core Web Vitals among FIELD_METRICS. */
export const CORE_FIELD_KEYS = ["lcp", "inp", "cls"];

/**
 * @param {{ good: number, poor: number }} metric
 * @param {number} value
 * @returns {"GOOD" | "NEEDS_IMPROVEMENT" | "POOR"}
 */
export function categorize(metric, value) {
  if (value <= metric.good) return "GOOD";
  if (value <= metric.poor) return "NEEDS_IMPROVEMENT";
  return "POOR";
}

/** Badge label and tone for a category. */
export const CATEGORY_BADGES = {
  GOOD: { label: "Good", tone: "success" },
  NEEDS_IMPROVEMENT: { label: "Needs improvement", tone: "warning" },
  POOR: { label: "Poor", tone: "critical" },
};

/**
 * @param {{ key: string }} metric
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatFieldValue(metric, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Not available";
  if (metric.key === "cls") return value.toFixed(2);
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value)} ms`;
}

/** "12%" for a 0-1 share. */
export const formatShare = (share) => `${Math.round(share * 100)}%`;
