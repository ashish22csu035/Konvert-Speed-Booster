/**
 * @file Regression detection for scheduled audits (T-30). Pure and
 * browser-safe.
 *
 * A scheduled audit is compared with the median of the previous comparable
 * audits (same page path and device; each is itself a median of 3 runs).
 * An alert is raised only when a metric is worse by more than both an
 * absolute and a relative margin, so ordinary run-to-run variation does not
 * alert. At least MIN_BASELINES previous audits are needed.
 */
import { median } from "../audits/median.js";

export const MIN_BASELINES = 2;
export const MAX_BASELINES = 3;

/**
 * Thresholds. `worse` is the direction of a regression; an alert needs the
 * change to exceed `absolute` AND (when set) `relative` × baseline.
 *
 * These are the defaults for every store. The margins are set above normal
 * run-to-run variation of a 3-run median (Lighthouse documents a few points
 * of score variance even then). detectRegressions accepts a different list,
 * so the values can be changed in one place; there is no per-store setting.
 */
export const REGRESSION_RULES = [
  { key: "performance", label: "Performance score", worse: "down", absolute: 10, relative: null, unit: "points", read: (audit) => audit.performanceScore },
  { key: "lcpMs", label: "Largest Contentful Paint (lab)", worse: "up", absolute: 500, relative: 0.2, unit: "ms", read: (audit) => audit.report?.metrics?.lcpMs },
  { key: "tbtMs", label: "Total Blocking Time (lab)", worse: "up", absolute: 200, relative: 0.3, unit: "ms", read: (audit) => audit.report?.metrics?.tbtMs },
  { key: "cls", label: "Cumulative Layout Shift (lab)", worse: "up", absolute: 0.05, relative: null, unit: "", read: (audit) => audit.report?.metrics?.cls },
];

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function formatValue(rule, value) {
  if (rule.unit === "ms") return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
  if (rule.unit === "points") return String(Math.round(value));
  return value.toFixed(3);
}

/**
 * @param {object} current The completed scheduled audit (with report).
 * @param {object[]} baselines Previous comparable completed audits, newest
 *   first; at most MAX_BASELINES are used.
 * @param {typeof REGRESSION_RULES} [rules]
 * @returns {{ status: "NOT_ENOUGH_HISTORY" | "OK" | "REGRESSED",
 *   regressions: { metric: string, message: string, details: object }[],
 *   checked: string[] }} `checked`: metrics that could be compared (both
 *   values present), regressed or not.
 */
export function detectRegressions(current, baselines, rules = REGRESSION_RULES) {
  const used = baselines.slice(0, MAX_BASELINES);
  if (used.length < MIN_BASELINES) return { status: "NOT_ENOUGH_HISTORY", regressions: [], checked: [] };

  const regressions = [];
  const checked = [];
  for (const rule of rules) {
    const now = rule.read(current);
    const base = median(used.map(rule.read));
    if (!isNumber(now) || !isNumber(base)) continue;
    checked.push(rule.key);
    const change = rule.worse === "up" ? now - base : base - now;
    const needed = Math.max(rule.absolute, rule.relative ? rule.relative * base : 0);
    if (change <= needed) continue;
    regressions.push({
      metric: rule.key,
      message:
        `${rule.label} went from ${formatValue(rule, base)} (median of the previous ${used.length} audits) ` +
        `to ${formatValue(rule, now)}. Alerts need a change of more than ${formatValue(rule, needed)}, ` +
        "so this is larger than normal variation between runs.",
      details: {
        baseline: base,
        current: now,
        change,
        threshold: needed,
        baselineAuditIds: used.map((audit) => audit.id),
      },
    });
  }
  return { status: regressions.length > 0 ? "REGRESSED" : "OK", regressions, checked };
}
