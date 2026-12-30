/**
 * @file Validation and statistics for real-user monitoring (T-29). Pure.
 *
 * The storefront sends `{ v: 1, page, device, metrics: { LCP: 2345.6, ... } }`
 * (storefront/src/rum.js). Everything else is refused: unknown fields,
 * unknown page types or devices, metric names outside the five measured,
 * non-numbers and values outside plausible bounds.
 */
import { categorize, FIELD_METRICS } from "../audits/field.js";

export const RUM_PAGE_TYPES = ["home", "product", "collection", "cart", "page", "blog", "article", "search", "other"];
export const RUM_DEVICES = ["mobile", "desktop"];
/** Largest accepted request body, in bytes. */
export const MAX_BODY_BYTES = 1024;
/**
 * Fewest samples for which a p75 is rated and shown as representative. With
 * fewer, a single slow or fast visit can move the 75th percentile across a
 * rating boundary (with 8 samples the p75 is just the 6th value), so such a
 * value is shown as "not enough data" instead of being rated.
 */
export const MIN_RUM_SAMPLES = 30;

// Upper bounds per metric (ms, or unitless for CLS). Values above are
// measurement errors or abuse, not page experiences.
const BOUNDS = { LCP: 120_000, INP: 60_000, CLS: 50, FCP: 120_000, TTFB: 120_000 };
const BY_RUM_NAME = Object.fromEntries(FIELD_METRICS.map((metric) => [metric.rum, metric]));

/**
 * @param {unknown} body Parsed JSON.
 * @returns {{ value: { page: string, device: string,
 *   samples: { metric: string, value: number }[] } } | { error: string }}
 */
export function validateRumPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "not-an-object" };
  const keys = Object.keys(body);
  if (keys.some((key) => !["v", "page", "device", "metrics"].includes(key))) return { error: "unknown-field" };
  if (body.v !== 1) return { error: "unsupported-version" };
  if (!RUM_PAGE_TYPES.includes(body.page)) return { error: "invalid-page" };
  if (!RUM_DEVICES.includes(body.device)) return { error: "invalid-device" };
  const metrics = body.metrics;
  if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return { error: "invalid-metrics" };
  const names = Object.keys(metrics);
  if (names.length === 0) return { error: "no-metrics" };
  const samples = [];
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(BOUNDS, name)) return { error: "unknown-metric" };
    const value = metrics[name];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > BOUNDS[name]) {
      return { error: "invalid-value" };
    }
    samples.push({ metric: name, value });
  }
  return { value: { page: body.page, device: body.device, samples } };
}

/**
 * Nearest-rank percentile: the smallest value with at least `p` of the
 * values at or below it. Exact for the stored samples; the Monitoring page
 * says so.
 *
 * @param {number[]} sortedValues Ascending.
 * @param {number} p Between 0 and 1.
 * @returns {number | null}
 */
export function nearestRank(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sortedValues.length));
  return sortedValues[rank - 1];
}

/** 0-based index of the p75 value in a sorted list of `count` values. */
export const p75Index = (count) => Math.max(1, Math.ceil(0.75 * count)) - 1;

/**
 * Rating of a RUM value with Google's thresholds.
 *
 * @param {string} rumName "LCP", "INP", ...
 * @param {number} value
 * @returns {"GOOD" | "NEEDS_IMPROVEMENT" | "POOR"}
 */
export function rateRumValue(rumName, value) {
  return categorize(BY_RUM_NAME[rumName], value);
}

/** The field metric definition for a RUM name. */
export const rumMetric = (rumName) => BY_RUM_NAME[rumName];
