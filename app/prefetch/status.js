/**
 * @file How the admin describes predictive prefetching: the setting, what
 * the server scan found about Shopify's native rules
 * (prefetch/native-rules.js), and what can only be seen in a visitor's
 * browser.
 *
 * Three different things, never mixed up:
 * - Configured: the merchant's setting and what the storefront received.
 * - Evidence: Shopify's rules seen (or not) by the server scan.
 * - Browser activity: whether rules were installed on a page and whether a
 *   page was actually prefetched. Only the visitor's browser knows; the
 *   runtime records its decision per page view
 *   (KonvertSpeedBooster.getActions(), PREFETCH_OUTCOMES below).
 * Konvert never claims to be prefetching because its setting is on.
 */
import { NATIVE_PREFETCH_STATES } from "./native-rules.js";

/** The runtime's per-page prefetch decisions (storefront/src/prefetch.js). */
export const PREFETCH_OUTCOMES = Object.freeze([
  { reason: "installed", label: "Konvert prefetch installed", description: "Konvert added its rules to the page. Only possible with a permission the app does not currently publish to live storefronts." },
  { reason: "page-has-speculation-rules", label: "Skipped: native rules present", description: "The page already has speculation rules (Shopify's or the theme's, an empty {} tag included), so Konvert added none." },
  { reason: "native-prefetch-assumed", label: "Skipped: native rules assumed", description: "Shopify's rules can arrive in a response header that page scripts cannot read, so Konvert assumes they are there and adds none." },
  { reason: "speculation-rules-unsupported", label: "Browser does not support speculation rules", description: "Firefox and Safari: no prefetching from Konvert or Shopify." },
  { reason: "data-saver", label: "Skipped: data saving on", description: "The visitor asked their browser to save data." },
  { reason: "slow-connection", label: "Skipped: slow connection", description: "The visitor's connection is 2G or slower." },
  { reason: "already-installed", label: "Already installed", description: "Konvert's rules were already on the page." },
]);

export const BROWSER_ACTIVITY_NOTE =
  "Rules being in place does not mean a page was prefetched: the visitor's browser decides, when they hold the pointer over a link or start to tap it. To see what happened on a page, open the storefront in Chrome or Edge, run KonvertSpeedBooster.getActions() in the console, and check DevTools > Application > Speculative loads.";

const NATIVE_MESSAGES = {
  [NATIVE_PREFETCH_STATES.NOT_OBSERVED]:
    "The last scan did not receive Shopify's prefetch rules. Shopify sends them only to real browsers, so this does not show that they are missing.",
  [NATIVE_PREFETCH_STATES.CHECK_FAILED]:
    "The last scan could not read the storefront (for example a password page or an error), so nothing is known about Shopify's prefetch rules from it.",
  [NATIVE_PREFETCH_STATES.NOT_CHECKED]:
    "No server scan has run yet, so Shopify's prefetch rules have not been checked.",
};

/**
 * The prefetch status for the admin.
 *
 * @param {{ optimizationEnabled: boolean, prefetchEnabled?: boolean,
 *   configVersion: number, syncedVersion: number | null }} settings
 * @param {ReturnType<typeof import("./native-rules.js").summarizeNativePrefetch> | null} evidence
 * @returns {{ state: "off" | "waiting" | "native-detected" | "unknown",
 *   tone: string, label: string, message: string, konvertRules: false }}
 *   `konvertRules` is always false: no permission for Konvert's own rules is
 *   published to live storefronts.
 */
export function describePrefetch(settings, evidence) {
  const deferral = "Konvert defers to Shopify's native prefetching and adds no rules of its own.";
  if (!settings.optimizationEnabled || settings.prefetchEnabled !== true) {
    return {
      state: "off",
      tone: "neutral",
      label: "Off",
      message: !settings.optimizationEnabled
        ? "Optimizations are switched off, so Konvert does nothing with prefetching. Shopify's own prefetching is not affected."
        : "Prefetching is off in Settings. Shopify's own prefetching is not affected.",
      konvertRules: false,
    };
  }
  if (settings.syncedVersion !== settings.configVersion) {
    return {
      state: "waiting",
      tone: "warning",
      label: "Waiting",
      message: `Your storefront has not received the latest settings yet. ${deferral}`,
      konvertRules: false,
    };
  }
  if (evidence?.state === NATIVE_PREFETCH_STATES.PRESENT) {
    const found = evidence.pages.filter((page) => page.status === "present").length;
    const source = evidence.shopifyRules ? "Shopify's prefetch rules" : "Speculation rules";
    return {
      state: "native-detected",
      tone: "info",
      label: "Shopify native prefetch detected",
      message: `${source} were found on ${found} of ${evidence.pages.length} scanned pages. ${deferral}`,
      konvertRules: false,
    };
  }
  return {
    state: "unknown",
    tone: "neutral",
    label: "Status unknown",
    message: `${NATIVE_MESSAGES[evidence?.state] ?? NATIVE_MESSAGES[NATIVE_PREFETCH_STATES.NOT_CHECKED]} Shopify normally prefetches on Online Store pages. ${deferral}`,
    konvertRules: false,
  };
}
