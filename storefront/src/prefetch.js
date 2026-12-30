/**
 * @file Predictive prefetching of storefront pages (T-23).
 *
 * Mechanism: the Speculation Rules API with document rules and "moderate"
 * eagerness. The browser prefetches a page's HTML only when the visitor shows
 * intent (holding the pointer over a link for about 200 ms, or starting to
 * tap it), so nothing is fetched for links nobody is about to open, and the
 * request never competes with the first screen's images (LCP).
 *
 * Why this mechanism:
 * - It prefetches only the HTML document, never subresources, and never runs
 *   the page's scripts (prefetch, not prerender), so analytics are not
 *   double-counted and no cart or checkout code runs.
 * - The browser applies its own limits and skips prefetching when the
 *   visitor has data saving or low memory.
 * - Browsers without support (currently Firefox and Safari) ignore it; we
 *   then add nothing, rather than a less careful fallback.
 * - preconnect and dns-prefetch added this late cannot help resources the
 *   page has already requested, so they are recommendations in the inventory
 *   instead of runtime actions.
 *
 * Shopify's own rules come first. Online Store pages get Shopify's
 * speculation rules (tag "shopify_storefront_moderate") from a
 * `Speculation-Rules` HTTP response header that points to
 * /cdn/shopifycloud/storefront/assets/storefront/...specrules-*.json, often
 * with an empty `<script type="speculationrules">{}</script>` in the HTML.
 * Those rules prefetch every page type Konvert would (products,
 * collections, pages, blogs) and more, with the same eagerness, so adding
 * ours would only compete for the browser's limits.
 *
 * Page JavaScript cannot read the page's response headers, so the runtime
 * cannot see header rules. It therefore defers by default:
 * - any speculation-rules tag on the page, even an empty `{}`, means the page
 *   has its own rules ("page-has-speculation-rules");
 * - otherwise Shopify's header rules are assumed ("native-prefetch-assumed"),
 *   unless the config carries `prefetchUntil`: a time, set by the server only
 *   after its own scan of the storefront positively found no native rules
 *   (app/prefetch/native-rules.js), and only for a limited time. Once that
 *   time passes the runtime defers again.
 * Shopify's or the theme's rules are never changed or removed.
 *
 * Never prefetched: cart, checkout, account, apps (app proxies), search,
 * policies pages that collect data, links opening elsewhere, links with
 * rel=nofollow and links marked data-konvert-no-prefetch.
 */

export const PREFETCH_SCRIPT_ATTRIBUTE = "data-konvert-prefetch";

const LOCALE = "{/:locale}?";
const INCLUDED = ["products", "collections", "pages", "blogs"];
const EXCLUDED = ["cart", "checkout", "checkouts", "account", "apps", "search", "challenge", "password", "tools"];

/**
 * The speculation rules Konvert installs. Same-origin links only (relative
 * patterns resolve against the page), on the store's browsing pages.
 */
export function buildSpeculationRules() {
  const include = INCLUDED.map((segment) => ({ href_matches: `${LOCALE}/${segment}/*` }));
  const exclude = EXCLUDED.map((segment) => ({ href_matches: `${LOCALE}/${segment}{/*}?` }));
  return {
    prefetch: [
      {
        source: "document",
        where: {
          and: [
            { or: include },
            { not: { or: exclude } },
            { not: { selector_matches: "[rel~=nofollow], [target=_blank], [download], [data-konvert-no-prefetch]" } },
          ],
        },
        eagerness: "moderate",
      },
    ],
  };
}

/**
 * Whether prefetching may be installed on this page.
 *
 * @param {Window} win
 * @param {unknown} [until] The config's `prefetchUntil`: Konvert's rules are
 *   allowed only while this is a time (ms since 1970) still in the future.
 * @returns {{ ok: boolean, reason: string }}
 */
export function checkPrefetchConditions(win, until) {
  const doc = win.document;
  const ScriptElement = win.HTMLScriptElement;
  if (!ScriptElement || typeof ScriptElement.supports !== "function" || !ScriptElement.supports("speculationrules")) {
    return { ok: false, reason: "speculation-rules-unsupported" };
  }
  const connection = win.navigator && win.navigator.connection;
  if (connection && connection.saveData === true) return { ok: false, reason: "data-saver" };
  if (connection && /(^|-)2g$/.test(String(connection.effectiveType || ""))) {
    return { ok: false, reason: "slow-connection" };
  }
  const existing = doc.querySelectorAll('script[type="speculationrules"]');
  for (let i = 0; i < existing.length; i += 1) {
    if (existing[i].hasAttribute(PREFETCH_SCRIPT_ATTRIBUTE)) return { ok: false, reason: "already-installed" };
  }
  // The theme or Shopify already sets speculation rules (an empty `{}` tag
  // included: Shopify prints one next to its header rules), so leave theirs
  // in charge.
  if (existing.length > 0) return { ok: false, reason: "page-has-speculation-rules" };
  // No tag, but Shopify's rules may come from a response header this script
  // cannot see: only a current permission from the server's scan lets ours in.
  // `until === +until` is true only for a number (never a string or object),
  // written this way to keep the core bundle small.
  if (!(until === +until && until > Date.now())) return { ok: false, reason: "native-prefetch-assumed" };
  return { ok: true, reason: "installed" };
}

/**
 * Adds the speculation rules to the page if the conditions allow.
 *
 * @param {Window} win
 * @param {unknown} [until] See checkPrefetchConditions.
 * @returns {{ installed: boolean, reason: string, remove: () => void }}
 */
export function installPrefetch(win, until) {
  const check = checkPrefetchConditions(win, until);
  if (!check.ok) return { installed: false, reason: check.reason, remove: () => {} };
  const doc = win.document;
  const script = doc.createElement("script");
  script.type = "speculationrules";
  script.setAttribute(PREFETCH_SCRIPT_ATTRIBUTE, "");
  script.textContent = JSON.stringify(buildSpeculationRules());
  doc.head.appendChild(script);
  return {
    installed: true,
    reason: check.reason,
    // Removing the rules cancels prefetches that have not happened yet.
    remove: () => {
      if (script.parentNode) script.parentNode.removeChild(script);
    },
  };
}
