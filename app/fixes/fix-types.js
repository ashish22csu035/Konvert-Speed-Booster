/**
 * @file Fix Center execution types and statuses. Pure and browser-safe.
 *
 * Every Fix Center issue (rules.js) maps to one way of acting on it:
 * - RUNTIME (type A): a Konvert storefront setting does it. Applied by
 *   saving the setting and publishing the config; rolled back by restoring
 *   the previous value.
 * - THEME_CODE (type B): a guided theme-code recommendation. Konvert reads
 *   the files of an unpublished theme (read_themes) and shows the one line
 *   to change, current and suggested side by side. The merchant makes the
 *   change in Shopify's code editor and marks it as made. Konvert never
 *   writes theme files: the app does not have, and does not request,
 *   write_themes.
 * - MANUAL (type C): the merchant follows the steps; Konvert records the
 *   attempt and a later audit verifies it.
 *
 * Nothing is "fixed" because a button was clicked: APPLIED and "attempted"
 * both lead to verification, and only a later audit (or scan, for scan
 * issues) of the same page that no longer detects the issue marks it
 * VERIFIED. A later audit that still detects it marks it FAILED; the
 * merchant can then try again (back to VERIFICATION_PENDING).
 */

export const FIX_TYPES = { RUNTIME: "RUNTIME", THEME_CODE: "THEME_CODE", MANUAL: "MANUAL" };

export const FIX_STATUSES = [
  "AVAILABLE",
  "AWAITING_APPROVAL",
  "APPROVED",
  "APPLYING",
  "APPLIED",
  "VERIFICATION_PENDING",
  "VERIFIED",
  "FAILED",
  "ROLLED_BACK",
  "REJECTED",
];

/** Statuses after which a new action for the same issue may be created. */
export const FINISHED_STATUSES = ["VERIFIED", "FAILED", "ROLLED_BACK", "REJECTED"];

/** The merchant has something to do: start, approve or make the change. */
export const AWAITING_MERCHANT = ["AVAILABLE", "AWAITING_APPROVAL", "APPROVED"];
/** Done or applied; waiting for a later audit or scan to decide. */
export const AWAITING_VERIFICATION = ["APPLIED", "VERIFICATION_PENDING"];

/** How each type is described to the merchant. */
export const TYPE_LABELS = {
  RUNTIME: "Automatic: Konvert storefront setting",
  THEME_CODE: "Guided: theme code change you make",
  MANUAL: "Manual: steps you follow",
};

// Issues with an automated action; everything else is MANUAL.
const RUNTIME_FIXES = {
  "scan-lazy-video-embed": { setting: "lazyEmbedsEnabled", label: "Lazy-load video embeds", to: true },
};
const THEME_FIXES = {
  "lcp-lazy-loaded": { change: "lcp-eager", label: "Load the main (LCP) image eagerly" },
};

/**
 * @param {string} issueKey A Fix Center issue id.
 * @returns {{ type: string, runtime?: object, theme?: object }}
 */
export function fixTypeFor(issueKey) {
  if (RUNTIME_FIXES[issueKey]) return { type: FIX_TYPES.RUNTIME, runtime: RUNTIME_FIXES[issueKey] };
  if (THEME_FIXES[issueKey]) return { type: FIX_TYPES.THEME_CODE, theme: THEME_FIXES[issueKey] };
  return { type: FIX_TYPES.MANUAL };
}

export const STATUS_BADGES = {
  AVAILABLE: { tone: "info", label: "Not started" },
  AWAITING_APPROVAL: { tone: "attention", label: "Awaiting your approval" },
  APPROVED: { tone: "info", label: "Approved, not applied" },
  APPLYING: { tone: "info", label: "Applying" },
  APPLIED: { tone: "info", label: "Applied" },
  VERIFICATION_PENDING: { tone: "warning", label: "Waiting for verification" },
  VERIFIED: { tone: "success", label: "Verified by a later audit" },
  FAILED: { tone: "critical", label: "Failed" },
  ROLLED_BACK: { tone: "neutral", label: "Rolled back" },
  REJECTED: { tone: "neutral", label: "Rejected" },
};
