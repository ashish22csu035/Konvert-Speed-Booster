// Turns a raw PageSpeed response (often over 1 MB) into the small set of values
// we store and display. Anything Google did not return stays `null`, never 0,
// because 0 would look like a real measurement.
//
// Only Lighthouse "lab" results are read. Real-user (CrUX) data in the same
// response is deliberately ignored in this version.
import { AuditError, ERROR_CODES } from "./audit-error.server.js";

const MAX_DIAGNOSTICS = 10;
// Lighthouse scores run from 0 to 1; 0.9 and above counts as passing.
const PASSING_SCORE = 0.9;

const METRIC_AUDIT_IDS = {
  lcpMs: "largest-contentful-paint",
  cls: "cumulative-layout-shift",
  tbtMs: "total-blocking-time",
  fcpMs: "first-contentful-paint",
  speedIndexMs: "speed-index",
};

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

// Converts 0-1 to the familiar 0-100 scale.
const toScore = (category) =>
  isNumber(category?.score) ? Math.round(category.score * 100) : null;

// Descriptions contain Markdown links such as "[Learn more](https://...)".
const toPlainText = (text = "") =>
  text
    .replace(/\[Learn[^\]]*\]\([^)]*\)\.?/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .trim()
    .slice(0, 300);

// Performance audits that did not pass, worst first. Reads the category's own
// list of audits, so it keeps working when Lighthouse renames individual ones.
function extractDiagnostics(lighthouse) {
  const refs = lighthouse.categories?.performance?.auditRefs ?? [];

  return (
    refs
      // "metrics" are shown separately; "hidden" audits are not meant for display.
      .filter((ref) => ref.group !== "metrics" && ref.group !== "hidden")
      .map((ref) => lighthouse.audits?.[ref.id])
      .filter(
        (audit) =>
          audit && isNumber(audit.score) && audit.score < PASSING_SCORE,
      )
      .sort((a, b) => a.score - b.score)
      .slice(0, MAX_DIAGNOSTICS)
      .map((audit) => ({
        id: audit.id,
        title: toPlainText(audit.title),
        description: toPlainText(audit.description),
        displayValue: audit.displayValue ?? null,
      }))
  );
}

export function parsePageSpeedResponse(response) {
  const lighthouse = response?.lighthouseResult;
  if (!lighthouse) {
    throw new AuditError("PageSpeed returned an incomplete response.", {
      code: ERROR_CODES.INVALID_RESPONSE,
    });
  }

  // Set when Lighthouse could not load the page properly.
  const runtimeCode = lighthouse.runtimeError?.code;
  if (runtimeCode && runtimeCode !== "NO_ERROR") {
    throw new AuditError(
      `PageSpeed could not load the page (${String(runtimeCode).slice(0, 60)}).`,
      { code: ERROR_CODES.PAGE_NOT_ANALYSABLE },
    );
  }

  const scores = {
    performance: toScore(lighthouse.categories?.performance),
    accessibility: toScore(lighthouse.categories?.accessibility),
    bestPractices: toScore(lighthouse.categories?.["best-practices"]),
    seo: toScore(lighthouse.categories?.seo),
  };

  const metrics = Object.fromEntries(
    Object.entries(METRIC_AUDIT_IDS).map(([name, auditId]) => {
      const value = lighthouse.audits?.[auditId]?.numericValue;
      return [name, isNumber(value) ? value : null];
    }),
  );

  const hasAnyResult = [...Object.values(scores), ...Object.values(metrics)].some(
    (value) => value !== null,
  );
  if (!hasAnyResult) {
    throw new AuditError(
      "PageSpeed returned no scores or metrics for this page.",
      { code: ERROR_CODES.INVALID_RESPONSE },
    );
  }

  return {
    finalUrl: lighthouse.finalDisplayedUrl ?? lighthouse.finalUrl ?? null,
    scores,
    metrics,
    diagnostics: extractDiagnostics(lighthouse),
    warnings: (lighthouse.runWarnings ?? []).slice(0, 5).map(toPlainText),
    lighthouseVersion: lighthouse.lighthouseVersion ?? null,
  };
}
