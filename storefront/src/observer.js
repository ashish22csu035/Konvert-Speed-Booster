/**
 * @file Entry point of the observer bundle
 * (extensions/speed-booster/assets/konvert-speed-booster-observer.js).
 *
 * The runtime core (runtime.js) loads this file only while optimizations are
 * on, after the page has loaded and the browser is idle, so the scanner,
 * vendor table and rules never cost anything on the first screen.
 *
 * It registers one frozen global, window.KonvertSpeedBoosterObserver, whose
 * observe() scans the page (scanner.js), classifies every resource
 * (classify.js) and decides what could be done (rules.js). Read-only: it
 * changes nothing on the page and sends nothing anywhere. Real-user
 * monitoring, when its setting is on, is a separate bundle that this one
 * loads for sampled page views (rum-loader.js).
 */
import { classifyResource } from "./classify.js";
import { evaluateResource } from "./rules.js";
import { scanDocument } from "./scanner.js";
import { startRumLoader } from "./rum-loader.js";

export const OBSERVER_VERSION = "0.3.0";
/** Format of getReport(), checked by app/services/resource-inventory.server.js. */
export const REPORT_FORMAT = "konvert-storefront-report";
export const REPORT_FORMAT_VERSION = 1;

/**
 * Scans and classifies the page.
 *
 * @param {Window} win
 * Also starts real-user monitoring when the config's `rum` allows it
 * (rum-loader.js; never throws).
 *
 * @param {{ storeHosts: string[], exclusions: string[],
 *   features: Record<string, boolean>, timingEntries: object[], rum?: unknown }} context
 * @returns {{ page: object, summary: object, scanMs: number | null,
 *   resources: object[] }} Each resource has `classification` and `decision`.
 */
export function observePage(win, context) {
  startRumLoader(win, context.rum);
  const scan = scanDocument(win, context.timingEntries || []);
  scan.resources.forEach((resource) => {
    resource.classification = classifyResource(resource, context);
    resource.decision = evaluateResource(resource, resource.classification, context);
  });
  return scan;
}

/**
 * The flat, classified list shown by KonvertSpeedBooster.getInventory().
 *
 * @param {ReturnType<typeof observePage>} scan
 */
export function toInventory(scan) {
  return scan.resources.map((resource) => ({
    url: resource.url,
    kind: resource.kind,
    loading: resource.loading,
    sizeBytes: resource.sizeBytes,
    durationMs: resource.durationMs,
    vendor: resource.classification.vendor,
    category: resource.classification.category,
    party: resource.classification.party,
    risk: resource.classification.risk,
    confidence: resource.classification.confidence,
    action: resource.decision.action,
    outcome: resource.decision.outcome,
    recommendation: resource.decision.recommendation,
  }));
}

/**
 * The report for "Import a browser report" in the admin, as JSON text. The
 * server classifies it again itself, so only the scanner's facts are sent:
 * addresses without query strings, kinds, loading, sizes and timings.
 *
 * @param {ReturnType<typeof observePage>} scan
 * @param {string} runtimeVersion
 * @returns {string}
 */
export function toReport(scan, runtimeVersion) {
  return JSON.stringify({
    format: REPORT_FORMAT,
    formatVersion: REPORT_FORMAT_VERSION,
    runtimeVersion,
    page: scan.page,
    summary: scan.summary,
    resources: scan.resources.map((resource) => {
      const copy = {};
      for (const key of Object.keys(resource)) {
        if (key !== "classification" && key !== "decision") copy[key] = resource[key];
      }
      return copy;
    }),
  });
}

/** Registers the observer for the runtime core. */
export function registerObserver(win) {
  if (!win || win.KonvertSpeedBoosterObserver) return;
  win.KonvertSpeedBoosterObserver = Object.freeze({
    version: OBSERVER_VERSION,
    observe: observePage,
    inventory: toInventory,
    report: toReport,
  });
}
