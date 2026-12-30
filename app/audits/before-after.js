/**
 * @file Before/after comparison of two audits of the same page (T-17). Pure
 * and browser-safe; it only subtracts saved values and never creates one.
 *
 * Two audits are comparable only when they tested the same page path on the
 * same device. A different theme is allowed — comparing before and after a
 * theme change is the point — but is reported so the merchant knows why the
 * result moved. A single-run audit compared with a median audit is also
 * reported, because a single run varies more.
 */
import { LAB_METRICS } from "./format.js";

const SCORE_KEYS = [
  ["performanceScore", "Performance"],
  ["accessibilityScore", "Accessibility"],
  ["bestPracticesScore", "Best Practices"],
  ["seoScore", "SEO"],
];

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * The path an audit tested ("/" when the URL cannot be read).
 *
 * @param {{ requestedUrl: string }} audit
 * @returns {string}
 */
export function auditPath(audit) {
  try {
    return new URL(audit.requestedUrl).pathname || "/";
  } catch {
    return "/";
  }
}

/**
 * Whether two audits may be compared: same device and same page path.
 *
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
export function isComparable(a, b) {
  return Boolean(a && b) && a.device === b.device && auditPath(a) === auditPath(b);
}

const runCount = (audit) => {
  const runs = audit.report?.runs;
  return Array.isArray(runs) && runs.length > 0 ? runs.length : 1;
};

/**
 * Compares a later audit with an earlier one.
 *
 * @param {object} before The earlier COMPLETED audit (with `report`).
 * @param {object} after The later COMPLETED audit (with `report`).
 * @returns {null | {
 *   beforeId: string, beforeDate: Date | string,
 *   scores: { key, label, before, after, change }[],
 *   metrics: { key, label, before, after, change, better: boolean | null }[],
 *   notes: string[],
 * }} Null when the audits are not comparable. A change is null when either
 *   side has no value; `better` follows the metric's direction (lower times
 *   and CLS are better).
 */
export function compareAudits(before, after) {
  if (!isComparable(before, after)) return null;

  const scores = SCORE_KEYS.map(([key, label]) => {
    const b = before[key];
    const a = after[key];
    return {
      key,
      label,
      before: isNumber(b) ? b : null,
      after: isNumber(a) ? a : null,
      change: isNumber(a) && isNumber(b) ? a - b : null,
    };
  });

  const beforeMetrics = before.report?.metrics ?? {};
  const afterMetrics = after.report?.metrics ?? {};
  const metrics = LAB_METRICS.map((metric) => {
    const b = beforeMetrics[metric.key];
    const a = afterMetrics[metric.key];
    const change = isNumber(a) && isNumber(b) ? a - b : null;
    return {
      key: metric.key,
      label: metric.label,
      before: isNumber(b) ? b : null,
      after: isNumber(a) ? a : null,
      change,
      better: change === null || change === 0 ? null : change < 0,
    };
  });

  const notes = [];
  if ((before.themeId ?? null) !== (after.themeId ?? null)) {
    notes.push("The two audits tested different themes.");
  }
  if (runCount(before) !== runCount(after)) {
    notes.push("One audit is a single run and the other a median of several runs; single runs vary more.");
  }

  return {
    beforeId: before.id,
    beforeDate: before.createdAt,
    scores,
    metrics,
    notes,
  };
}

/**
 * The most recent earlier audit comparable with `audit`, from a list.
 *
 * @param {object} audit
 * @param {object[]} candidates COMPLETED audits of the same shop, any order.
 * @returns {object | null}
 */
export function findPrevious(audit, candidates) {
  const time = new Date(audit.createdAt).getTime();
  return (
    candidates
      .filter(
        (other) =>
          other.id !== audit.id &&
          new Date(other.createdAt).getTime() < time &&
          isComparable(other, audit),
      )
      .sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))[0] ?? null
  );
}
