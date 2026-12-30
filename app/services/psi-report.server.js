/**
 * @file Turns a raw PageSpeed response (often over 1 MB) into the small set of
 * values we store and display. Anything Google did not return stays `null`,
 * never 0, because 0 would look like a real measurement.
 *
 * Lighthouse "lab" results are the main content. Real-user (CrUX) data in the
 * same response was ignored at first; since the Audits page redesign its
 * LCP, INP and CLS percentiles are kept separately under `field`, labelled
 * with whether they describe the page or only the whole site (origin), and
 * are never mixed with lab values.
 *
 * A pure function with no network or database access. Called by
 * run-audit.server.js; its output is saved by completeAudit
 * (audit-store.server.js) and displayed through audits/format.js.
 */
import { AuditError, ERROR_CODES } from "./audit-error.server.js";

const MAX_DIAGNOSTICS = 10;
// Failing accessibility and SEO audits kept per category.
const MAX_CATEGORY_ISSUES = 5;
// Lighthouse scores run from 0 to 1; 0.9 and above counts as passing.
const PASSING_SCORE = 0.9;

const METRIC_AUDIT_IDS = {
  lcpMs: "largest-contentful-paint",
  cls: "cumulative-layout-shift",
  tbtMs: "total-blocking-time",
  fcpMs: "first-contentful-paint",
  speedIndexMs: "speed-index",
  // How long the server took to answer the main document request, in the lab.
  ttfbMs: "server-response-time",
};

// CrUX metric names in PageSpeed's loadingExperience, and their scale: CLS is
// reported multiplied by 100.
const FIELD_METRICS = {
  lcpMs: ["LARGEST_CONTENTFUL_PAINT_MS", 1],
  inpMs: ["INTERACTION_TO_NEXT_PAINT", 1],
  cls: ["CUMULATIVE_LAYOUT_SHIFT_SCORE", 100],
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
        score: audit.score,
        // Lighthouse's own estimates, kept only when it gave them: savings
        // per metric (ms, or unitless for CLS) and overall ms / bytes.
        metricSavings: readMetricSavings(audit.metricSavings),
        savingsMs: positiveOrNull(audit.details?.overallSavingsMs),
        savingsBytes: positiveOrNull(audit.details?.overallSavingsBytes),
      }))
  );
}

const positiveOrNull = (value) => (isNumber(value) && value > 0 ? value : null);

function readMetricSavings(savings) {
  if (!savings || typeof savings !== "object") return null;
  const kept = Object.fromEntries(
    Object.entries(savings).filter(
      ([name, value]) => /^[A-Z]{2,4}$/.test(name) && isNumber(value) && value > 0,
    ),
  );
  return Object.keys(kept).length > 0 ? kept : null;
}

// Failing accessibility and SEO audits (score below 0.9), worst first. Audits
// without a score (manual checks, not applicable) are left out.
function extractCategoryIssues(lighthouse, categoryId) {
  const refs = lighthouse.categories?.[categoryId]?.auditRefs ?? [];

  return refs
    .filter((ref) => ref.group !== "hidden" && ref.weight !== 0)
    .map((ref) => lighthouse.audits?.[ref.id])
    .filter((audit) => audit && isNumber(audit.score) && audit.score < PASSING_SCORE)
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_CATEGORY_ISSUES)
    .map((audit) => ({
      id: audit.id,
      category: categoryId,
      title: toPlainText(audit.title),
      description: toPlainText(audit.description),
      score: audit.score,
    }));
}

// Structured evidence (T-13) from Lighthouse 13 "insight" audits. Lighthouse
// 13 removed the older audits (largest-contentful-paint-element,
// render-blocking-resources, third-party-summary); these replace them.
const MAX_INSIGHT_ITEMS = 10;
const MAX_TEXT = 300;

const shortText = (value) =>
  typeof value === "string" && value.length > 0 ? value.slice(0, MAX_TEXT) : null;
const numberOrNull = (value) => (isNumber(value) ? value : null);
const detailItems = (audit) =>
  Array.isArray(audit?.details?.items) ? audit.details.items : [];

// The LCP element as Lighthouse described it (CSS selector, label and a
// truncated HTML snippet), the time spent in each LCP phase, and the
// discovery checklist (lazy-loading, discoverability, fetchpriority).
function extractLcpInsight(audits) {
  const breakdownItems = detailItems(audits?.["lcp-breakdown-insight"]);
  const discoveryItems = detailItems(audits?.["lcp-discovery-insight"]);
  const node = [...breakdownItems, ...discoveryItems].find(
    (item) => item?.type === "node",
  );
  const phaseTable = breakdownItems.find((item) => item?.type === "table");
  const checklistItem = discoveryItems.find((item) => item?.type === "checklist");

  const phases = (phaseTable?.items ?? [])
    .filter((item) => typeof item?.subpart === "string" && isNumber(item.duration))
    .map((item) => ({
      subpart: item.subpart.slice(0, 40),
      label: shortText(item.label) ?? item.subpart.slice(0, 40),
      durationMs: item.duration,
    }));

  let checklist = null;
  if (checklistItem?.items && typeof checklistItem.items === "object") {
    checklist = Object.fromEntries(
      ["eagerlyLoaded", "requestDiscoverable", "priorityHinted"].map((key) => [
        key,
        typeof checklistItem.items[key]?.value === "boolean"
          ? checklistItem.items[key].value
          : null,
      ]),
    );
  }

  const element = node
    ? {
        selector: shortText(node.selector),
        nodeLabel: shortText(node.nodeLabel),
        snippet: shortText(node.snippet),
      }
    : null;

  if (!element && phases.length === 0 && !checklist) return null;
  return { element, phases, checklist };
}

// Requests that blocked the first render: URL, size and the time Lighthouse
// attributes to each (null when it did not give one).
function extractRenderBlocking(audits) {
  return detailItems(audits?.["render-blocking-insight"])
    .filter((item) => typeof item?.url === "string")
    .slice(0, MAX_INSIGHT_ITEMS)
    .map((item) => ({
      url: item.url.slice(0, MAX_TEXT),
      transferBytes: numberOrNull(item.totalBytes),
      durationMs: numberOrNull(item.wastedMs),
    }));
}

// Third-party code grouped by vendor, most main-thread time first.
function extractThirdParties(audits) {
  return detailItems(audits?.["third-parties-insight"])
    .filter((item) => typeof item?.entity === "string")
    .map((item) => ({
      entity: item.entity.slice(0, 100),
      transferBytes: numberOrNull(item.transferSize),
      mainThreadMs: numberOrNull(item.mainThreadTime),
    }))
    .sort((a, b) => (b.mainThreadMs ?? 0) - (a.mainThreadMs ?? 0))
    .slice(0, MAX_INSIGHT_ITEMS);
}

// Images Lighthouse says could be smaller, with its reasons. Read-only
// evidence; nothing here changes an image.
function extractImageDelivery(audits) {
  return detailItems(audits?.["image-delivery-insight"])
    .filter((item) => typeof item?.url === "string")
    .slice(0, MAX_INSIGHT_ITEMS)
    .map((item) => ({
      url: item.url.slice(0, MAX_TEXT),
      totalBytes: numberOrNull(item.totalBytes),
      wastedBytes: numberOrNull(item.wastedBytes),
      reasons: (item.subItems?.items ?? [])
        .map((sub) => shortText(sub?.reason))
        .filter(Boolean)
        .slice(0, 3),
    }));
}

/**
 * Structured diagnostics from Lighthouse insight audits. Every part is empty
 * (null or []) when Lighthouse did not return it; nothing is estimated.
 *
 * @param {object} lighthouse The response's lighthouseResult.
 * @returns {{ lcp: { element: { selector, nodeLabel, snippet } | null,
 *     phases: { subpart, label, durationMs }[],
 *     checklist: { eagerlyLoaded, requestDiscoverable, priorityHinted } | null } | null,
 *   renderBlocking: { url, transferBytes, durationMs }[],
 *   thirdParties: { entity, transferBytes, mainThreadMs }[],
 *   images: { url, totalBytes, wastedBytes, reasons: string[] }[] }}
 */
export function extractInsights(lighthouse) {
  const audits = lighthouse?.audits;
  return {
    lcp: extractLcpInsight(audits),
    renderBlocking: extractRenderBlocking(audits),
    thirdParties: extractThirdParties(audits),
    images: extractImageDelivery(audits),
  };
}

/**
 * Real-user (CrUX, 28-day) percentiles from the PageSpeed response, or null
 * when Google has none for this page or site. Page-level data is preferred;
 * when only site-wide (origin) data exists, `scope` says so.
 *
 * @param {object} response Raw PageSpeed JSON.
 * @returns {{ scope: "page" | "origin", overallCategory: string | null,
 *   lcpMs, inpMs, cls }| null} Each metric is { value, category } or null.
 */
function extractFieldData(response) {
  const page = response?.loadingExperience;
  const origin = response?.originLoadingExperience;
  let source = null;
  if (page?.metrics && !page.origin_fallback) source = { scope: "page", data: page };
  else if (origin?.metrics) source = { scope: "origin", data: origin };
  else if (page?.metrics) source = { scope: "origin", data: page };
  if (!source) return null;

  const metrics = Object.fromEntries(
    Object.entries(FIELD_METRICS).map(([name, [key, scale]]) => {
      const entry = source.data.metrics[key];
      return [
        name,
        isNumber(entry?.percentile)
          ? { value: entry.percentile / scale, category: entry.category ?? null }
          : null,
      ];
    }),
  );
  if (Object.values(metrics).every((value) => value === null)) return null;

  return {
    scope: source.scope,
    overallCategory: source.data.overall_category ?? null,
    ...metrics,
  };
}

/**
 * Extracts the values we keep from a PageSpeed response.
 *
 * @param {object} response Raw JSON from fetchPageSpeed.
 * @returns {{
 *   finalUrl: string | null,
 *   scores: { performance, accessibility, bestPractices, seo },
 *   metrics: { lcpMs, cls, tbtMs, fcpMs, speedIndexMs, ttfbMs },
 *   diagnostics: { id: string, title: string, description: string,
 *     displayValue: string | null, score: number, metricSavings: object | null,
 *     savingsMs: number | null, savingsBytes: number | null }[],
 *   categoryIssues: { id, category: "accessibility" | "seo", title, description, score }[],
 *   field: object | null,
 *   insights: object,  (see extractInsights)
 *   warnings: string[],
 *   lighthouseVersion: string | null,
 * }} Scores are 0–100 and metrics are numbers; any of them may be null.
 *   Diagnostics are up to 10 failing performance audits, worst first, as plain
 *   text. Warnings are up to 5.
 * @throws {AuditError} INVALID_RESPONSE when there is no Lighthouse result or
 *   no score or metric at all; PAGE_NOT_ANALYSABLE when Lighthouse reports
 *   that it could not load the page.
 */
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
    categoryIssues: [
      ...extractCategoryIssues(lighthouse, "accessibility"),
      ...extractCategoryIssues(lighthouse, "seo"),
    ],
    field: extractFieldData(response),
    insights: extractInsights(lighthouse),
    warnings: (lighthouse.runWarnings ?? []).slice(0, 5).map(toPlainText),
    lighthouseVersion: lighthouse.lighthouseVersion ?? null,
  };
}
