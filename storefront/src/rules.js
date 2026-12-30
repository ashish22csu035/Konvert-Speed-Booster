/**
 * @file Optimization rules engine (T-25): decides, for each classified
 * resource, which action applies and whether it may run automatically.
 *
 * Shared by the storefront runtime and the server. Pure functions.
 *
 * Order of authority, highest first:
 * 1. The master switch (checked by the runtime before anything runs).
 * 2. Merchant exclusions: an excluded resource is never changed.
 * 3. Critical protection: critical resources are never changed.
 * 4. Rules, by priority. A matching rule is only a proposal: its action runs
 *    automatically only if it is implemented, its feature is switched on,
 *    and the runtime's own checks for that element pass as well.
 *
 * Script deferral is deliberately not implemented as an automatic action.
 * The T-19 spike (docs/phase3/T-19-script-interception-feasibility.md) showed
 * that scripts cannot be held back reliably from an app embed, so the defer
 * rule only produces a recommendation.
 */
import { matchExclusion } from "./exclusions.js";
import { videoEmbedVendor } from "./video-hosts.js";


/** Actions, with whether the runtime can perform them automatically. */
export const ACTIONS = {
  observe: { label: "Observe only", automatic: false },
  exclude: { label: "Never optimize", automatic: false },
  "lazy-load": { label: "Lazy-load", automatic: true },
  defer: { label: "Defer", automatic: false },
  prefetch: { label: "Prefetch", automatic: true },
  preconnect: { label: "Preconnect", automatic: false },
};

/**
 * Decision outcomes:
 * - "excluded": the merchant excluded it;
 * - "protected": critical, never changed;
 * - "eligible": the runtime may apply the action (subject to its checks);
 * - "available": an automatic action exists but its setting is off;
 * - "recommendation": advice for the merchant or theme developer only;
 * - "observe": nothing to do.
 */
export const OUTCOMES = ["excluded", "protected", "eligible", "available", "recommendation", "observe"];

const NON_CRITICAL_SCRIPT_CATEGORIES = ["analytics", "advertising", "marketing", "chat", "reviews", "search", "app"];

/**
 * The rules, highest priority first. Fields:
 * - id, priority, enabled: identity and order; disabled rules never match;
 * - match(resource, classification): the matching conditions;
 * - action: from ACTIONS; feature: the setting that allows it (if automatic);
 * - safety: the risk level the rule is written for;
 * - exclusions: extra conditions that stop the rule (checked by match);
 * - reason: why the rule exists; validation: what must hold before applying;
 * - recommend(resource, classification): merchant-facing advice.
 */
export const RULES = [
  {
    id: "protect-critical",
    priority: 900,
    enabled: true,
    action: "exclude",
    safety: "critical",
    match: (resource, c) => c.risk === "critical",
    reason: "Cart, checkout, payment, consent, customer accounts, Shopify core, product functionality and the theme's own scripts and styles are never changed automatically.",
    validation: [],
    recommend: () => "Leave as is. Konvert never changes this resource.",
  },
  {
    id: "lazy-video-embed",
    priority: 500,
    enabled: true,
    action: "lazy-load",
    feature: "lazyEmbeds",
    safety: "safe-candidate",
    exclusions: ["YouTube embeds with enablejsapi=1 (controlled by page scripts)", "Vimeo embeds with api=1", "autoplay embeds", "embeds that already set a loading attribute"],
    // Only players that load with the page: lazy ones, and ones inside a
    // <template> (the theme already loads them on demand), need nothing.
    match: (resource) =>
      resource.kind === "iframe" &&
      videoEmbedVendor(resource) !== null &&
      (resource.loading === "eager" || resource.loading === null),
    reason: "Video players load hundreds of kilobytes of scripts. Holding back the player until the visitor scrolls near it is a verified, reversible change that reserves the same space.",
    validation: [
      "below the first screen when the page starts",
      "no loading attribute set by the theme",
      "not controlled by page scripts (no enablejsapi=1 or api=1)",
      "not autoplaying",
      "not inside a form",
      "IntersectionObserver available",
    ],
    recommend: () => "Can be lazy-loaded automatically: turn on \"Lazy-load video embeds\" in Settings.",
  },
  {
    id: "defer-blocking-third-party-script",
    priority: 300,
    enabled: true,
    action: "defer",
    safety: "investigate",
    match: (resource, c) =>
      resource.kind === "script" &&
      c.party === "third" &&
      NON_CRITICAL_SCRIPT_CATEGORIES.indexOf(c.category) !== -1 &&
      resource.loading === "blocking",
    reason: "A third-party script without async or defer stops the browser from building the page until it has downloaded and run.",
    validation: ["Automatic deferral is not available: scripts cannot be held back reliably (see the T-19 report)."],
    recommend: (resource, c) =>
      `${c.vendor} loads without async or defer, which blocks the page. Ask the app or vendor whether it can load with async or defer, or through Shopify's app embeds.`,
  },
  {
    id: "lazy-offscreen-image",
    priority: 250,
    enabled: true,
    action: "lazy-load",
    safety: "investigate",
    match: (resource) =>
      resource.kind === "image" && resource.inViewport === false && resource.loading !== "lazy",
    reason: "Images outside the first screen that load eagerly compete with the content the visitor sees first.",
    validation: ["Not automatic: changing loading after the page has started does not stop the download."],
    recommend: () => "This image is outside the first screen but loads eagerly. Add loading=\"lazy\" to it in the theme.",
  },
  {
    id: "eager-first-screen-image",
    priority: 240,
    enabled: true,
    action: "observe",
    safety: "investigate",
    match: (resource) => resource.kind === "image" && resource.inViewport === true && resource.loading === "lazy",
    reason: "A lazy-loaded image in the first screen starts late, which can delay Largest Contentful Paint.",
    validation: [],
    recommend: () => "This image is in the first screen but lazy-loaded. Remove loading=\"lazy\" from it in the theme.",
  },
  {
    id: "oversized-image",
    priority: 230,
    enabled: true,
    action: "observe",
    safety: "investigate",
    match: (resource) =>
      resource.kind === "image" &&
      resource.naturalWidth > 0 &&
      resource.displayWidth > 0 &&
      resource.naturalWidth >= resource.displayWidth * 2.5 &&
      resource.naturalWidth - resource.displayWidth >= 300,
    reason: "An image much wider than its displayed size wastes bandwidth.",
    validation: [],
    recommend: (resource) =>
      `Downloaded ${resource.naturalWidth} px wide but shown ${resource.displayWidth} px wide (on the device that produced this scan). Use an image size closer to the displayed width.`,
  },
  {
    id: "preconnect-third-party-font",
    priority: 200,
    enabled: true,
    action: "preconnect",
    safety: "investigate",
    match: (resource, c) => resource.kind === "font" && c.party === "third",
    reason: "Fonts from another domain need a new connection before they can download.",
    validation: ["Not automatic: a hint added after the page has started cannot speed up resources already requested."],
    recommend: (resource) =>
      `Fonts load from ${resource.host}. Add <link rel="preconnect" href="https://${resource.host}" crossorigin> near the top of the theme, or host the font on Shopify.`,
  },
  {
    id: "observe-unknown",
    priority: 100,
    enabled: true,
    action: "observe",
    safety: "unknown",
    match: (resource, c) => c.risk === "unknown",
    reason: "Unrecognised resources are observed only until they are identified.",
    validation: [],
    recommend: () => "Observed only: the vendor is not recognised. Add it to the exclusions in Settings if it must never be changed.",
  },
];

/**
 * Decides what happens to one resource.
 *
 * @param {object} resource Scanner output (url, kind, loading, ...).
 * @param {object} classification classifyResource output.
 * @param {{ exclusions?: string[], features?: Record<string, boolean> }} [context]
 * @returns {{ ruleId: string | null, action: string, outcome: string,
 *   recommendation: string, reason: string }}
 */
export function evaluateResource(resource, classification, context) {
  const exclusions = (context && context.exclusions) || [];
  const features = (context && context.features) || {};

  const excludedBy = matchExclusion(resource.url, exclusions);
  if (excludedBy) {
    return {
      ruleId: "merchant-exclusion",
      action: "exclude",
      outcome: "excluded",
      recommendation: "Excluded in Settings: Konvert never changes this resource.",
      reason: `Matches the exclusion "${excludedBy}".`,
    };
  }

  for (const rule of RULES) {
    if (!rule.enabled || !rule.match(resource, classification)) continue;
    let outcome;
    if (rule.action === "exclude") outcome = "protected";
    else if (rule.action === "observe") outcome = rule.id === "observe-unknown" ? "observe" : "recommendation";
    else if (!ACTIONS[rule.action].automatic || !rule.feature) outcome = "recommendation";
    else outcome = features[rule.feature] === true ? "eligible" : "available";
    return {
      ruleId: rule.id,
      action: rule.action,
      outcome,
      recommendation: rule.recommend(resource, classification),
      reason: rule.reason,
    };
  }

  return {
    ruleId: null,
    action: "observe",
    outcome: "observe",
    recommendation: "No action suggested.",
    reason: "No optimization rule applies to this resource.",
  };
}
