/**
 * @file Display helpers shared by the audit pages and components. Safe to run
 * in the browser: no server imports and no secrets.
 *
 * Used by routes/app.audits_.$auditId.jsx and components/audits/*. The values
 * formatted here come from AuditRun records (see services/audit-store.server.js)
 * and from the report JSON built by services/psi-report.server.js.
 */

/** Shown instead of a value that PageSpeed did not return. Never shown as 0. */
export const NOT_AVAILABLE = "Not available";

/** Labels for the AuditDevice enum stored in the database. */
export const DEVICE_LABELS = { MOBILE: "Mobile", DESKTOP: "Desktop" };

/** Polaris badge text and tone for each AuditStatus value. */
export const STATUS_BADGES = {
  QUEUED: { label: "Queued", tone: "info" },
  RUNNING: { label: "Running", tone: "info" },
  COMPLETED: { label: "Completed", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
};

/**
 * Rates a 0–100 Lighthouse score using Lighthouse's own bands: 90–100 good,
 * 50–89 needs improvement, below 50 poor.
 *
 * @param {number | null | undefined} score A score on the 0–100 scale.
 * @returns {{ label: string, tone: string }} Badge text and Polaris tone.
 *   A missing score gets a neutral "Not available" rather than "Poor".
 */
export function describeScore(score) {
  if (score === null || score === undefined) {
    return { label: NOT_AVAILABLE, tone: "neutral" };
  }
  if (score >= 90) return { label: "Good", tone: "success" };
  if (score >= 50) return { label: "Needs improvement", tone: "warning" };
  return { label: "Poor", tone: "critical" };
}

const asSeconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/**
 * The lab metrics shown on a report, in display order. Each `key` matches a
 * field of `report.metrics` written by psi-report.server.js; values ending in
 * `Ms` are milliseconds, CLS has no unit. INP is absent because a lab test
 * cannot measure it.
 */
export const LAB_METRICS = [
  { key: "lcpMs", label: "Largest Contentful Paint (LCP)", format: asSeconds },
  {
    key: "cls",
    label: "Cumulative Layout Shift (CLS)",
    format: (value) => value.toFixed(2),
  },
  {
    key: "tbtMs",
    label: "Total Blocking Time (TBT)",
    format: (value) => `${Math.round(value)} ms`,
  },
  { key: "fcpMs", label: "First Contentful Paint (FCP)", format: asSeconds },
  { key: "speedIndexMs", label: "Speed Index", format: asSeconds },
];

/**
 * Formats one metric value for display. A missing metric must never be shown
 * as 0, because 0 would look like a real (perfect) measurement.
 *
 * @param {{ format: (value: number) => string }} metric An entry of LAB_METRICS.
 * @param {unknown} value The stored value, possibly null or missing.
 * @returns {string} The formatted value, or NOT_AVAILABLE.
 */
export function formatMetric(metric, value) {
  return typeof value === "number" ? metric.format(value) : NOT_AVAILABLE;
}

/**
 * Formats a date such as "Dec 17, 2026, 4:57 AM UTC".
 *
 * A fixed locale and time zone give the same text on the server and in the
 * browser, which React requires when it takes over a server-rendered page.
 * The trade-off is that merchants see UTC, not their local time.
 *
 * @param {Date | string} date A Date, or an ISO string as loaders serialise it.
 * @returns {string}
 */
export function formatDateTime(date) {
  const text = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(date));

  return `${text} UTC`;
}

/**
 * Lab metrics shown under "Additional metrics" on the redesigned report,
 * besides LCP and CLS (shown with the Core Web Vitals). TTFB is Lighthouse's
 * "server response time" for the main document, measured in the lab.
 */
export const OTHER_LAB_METRICS = [
  { key: "fcpMs", label: "First Contentful Paint (FCP)", format: asSeconds },
  { key: "speedIndexMs", label: "Speed Index", format: asSeconds },
  {
    key: "tbtMs",
    label: "Total Blocking Time (TBT)",
    format: (value) => `${Math.round(value)} ms`,
  },
  {
    key: "ttfbMs",
    label: "Server response time (TTFB)",
    format: (value) => `${Math.round(value)} ms`,
  },
];

/**
 * Core Web Vitals with Google's published thresholds (web.dev/vitals):
 * good at or below `good`, poor above `poor`. Used to rate lab values; field
 * values use the category Google returns with them.
 */
export const CORE_WEB_VITALS = [
  {
    key: "lcpMs",
    short: "LCP",
    label: "Largest Contentful Paint",
    good: 2500,
    poor: 4000,
    format: asSeconds,
  },
  {
    key: "inpMs",
    short: "INP",
    label: "Interaction to Next Paint",
    good: 200,
    poor: 500,
    format: (value) => `${Math.round(value)} ms`,
  },
  {
    key: "cls",
    short: "CLS",
    label: "Cumulative Layout Shift",
    good: 0.1,
    poor: 0.25,
    format: (value) => value.toFixed(2),
  },
];

/**
 * Rates a metric value against a CORE_WEB_VITALS entry.
 *
 * @returns {{ label: string, tone: string }}
 */
export function rateVital(vital, value) {
  if (typeof value !== "number") return { label: NOT_AVAILABLE, tone: "neutral" };
  if (value <= vital.good) return { label: "Good", tone: "success" };
  if (value <= vital.poor) return { label: "Needs improvement", tone: "warning" };
  return { label: "Poor", tone: "critical" };
}

/** Badge for a CrUX category (FAST, AVERAGE, SLOW). */
export function describeFieldCategory(category) {
  if (category === "FAST") return { label: "Good", tone: "success" };
  if (category === "AVERAGE") return { label: "Needs improvement", tone: "warning" };
  if (category === "SLOW") return { label: "Poor", tone: "critical" };
  return { label: "No rating", tone: "neutral" };
}

/** A date without the time, e.g. "Dec 17, 2026" (UTC, like formatDateTime). */
export function formatDate(date) {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(date));
}
