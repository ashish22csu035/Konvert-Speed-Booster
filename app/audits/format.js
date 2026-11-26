// Display helpers shared by the audit pages. Safe to run in the browser.

export const NOT_AVAILABLE = "Not available";

export const DEVICE_LABELS = { MOBILE: "Mobile", DESKTOP: "Desktop" };

export const STATUS_BADGES = {
  RUNNING: { label: "Running", tone: "info" },
  COMPLETED: { label: "Completed", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
};

// Lighthouse's own bands: 90-100 good, 50-89 needs improvement, below 50 poor.
export function describeScore(score) {
  if (score === null || score === undefined) {
    return { label: NOT_AVAILABLE, tone: "neutral" };
  }
  if (score >= 90) return { label: "Good", tone: "success" };
  if (score >= 50) return { label: "Needs improvement", tone: "warning" };
  return { label: "Poor", tone: "critical" };
}

const asSeconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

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

// A missing metric must never be shown as 0.
export function formatMetric(metric, value) {
  return typeof value === "number" ? metric.format(value) : NOT_AVAILABLE;
}

// A fixed locale and time zone give the same text on the server and in the
// browser, which React requires when it takes over a server-rendered page.
export function formatDateTime(date) {
  const text = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(date));

  return `${text} UTC`;
}
